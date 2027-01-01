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

const {
	ACTION_IDS,
	PANEL_PATH,
	menuAction,
	menuActions,
	menuChoice,
	menuInput,
	menuSections,
	openPanel,
	panelOpener,
	panelUrl,
	runMenuAction,
} = await import("../core/menu.mjs");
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
		assert.ok(["info", "action", "choice", "input"].includes(action.kind), `${action.id} declares an affordance`);
		assert.deepEqual(menuAction(action.id), action, `${action.id} is findable by id`);
	}
	// A host that offers a list must not offer an action that answers "unknown".
	// Every action in the model is wired here, with one value for each choice.
	const chosenValues = {
		"set-warp-mode": "auto",
		"set-warp-exit-mode": "fifo",
		"set-warp-max-exits": 3,
		"set-warp-pool-size": 4,
		"set-wire-mode": "v2",
	};
	for (const id of ACTION_IDS) {
		const result = await runMenuAction(id, {
			value: chosenValues[id],
			deps: {
				status: async () => healthy,
				recycle: async () => ({ state: "recycled" }),
				config: { write: async () => true, where: async () => ({}) },
				warpConfig: { write: async () => ({ ok: true, title: "Pool del proxy WARP en 4", lines: [] }) },
				catalog: async () => ({ models: [{ id: "modelo-a" }], source: "relay /models" }),
				refresh: async () => ({ models: [{ id: "modelo-a" }], source: "relay /models" }),
				publish: async () => 1,
				materialize: async () => ({ status: "unchanged", path: "/tmp/x/relay.mjs" }),
				runtime: async () => ({ bunReady: true, binaryPresent: false }),
				warpInstall: async () => ({ status: "unchanged" }),
			},
		});
		assert.notEqual(result.title, "Acción desconocida", `${id} is implemented`);
		assert.notEqual(result.title, "Acción sin implementar", `${id} has a handler`);
		assert.notEqual(result.title, "Acción no disponible", `${id} found its collaborators`);
		assert.notEqual(result.title, "La acción falló", `${id} ran without throwing`);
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

test("a recycle accepts control.recycleWarp's status shape, not only state", async () => {
	const recycled = await runMenuAction("recycle-warp", {
		deps: { recycle: async () => ({ status: "recycled", body: {} }) },
	});
	assert.equal(recycled.ok, true, "a real recycled answer must not be reported as a failure");

	const refused = await runMenuAction("recycle-warp", {
		deps: { recycle: async () => ({ status: "refused", reason: "proxy_down" }) },
	});
	assert.equal(refused.ok, false);
	assert.deepEqual(refused.lines, ["proxy_down"]);
});

test("a recycle brings WARP back first and refuses plainly when it cannot", async () => {
	let ensured = 0;
	let recycled = 0;
	const ok = await runMenuAction("recycle-warp", {
		deps: {
			ensureWarp: async () => (ensured++, true),
			recycle: async () => (recycled++, { status: "recycled" }),
		},
	});
	assert.equal(ok.ok, true);
	assert.deepEqual([ensured, recycled], [1, 1]);

	const down = await runMenuAction("recycle-warp", {
		deps: {
			ensureWarp: async () => false,
			recycle: async () => {
				recycled++;
				return { status: "recycled" };
			},
		},
	});
	assert.equal(down.ok, false);
	assert.equal(down.title, "El proxy WARP no responde");
	assert.equal(recycled, 1, "a dead proxy must not reach the relay's recycle route");
	assert.match(down.lines.join("\n"), /Instalá o actualizá WARP/);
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
	const result = await runMenuAction("accion-que-no-existe");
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

// ---------------------------------------------------------------------------
// Parity with Pi's menu: protocol, models, session refresh and the two installs
// (S2, S3, S4, S6)
// ---------------------------------------------------------------------------

/** The eight rows Pi's `MENU_ITEMS` carries, verbatim from the owner's order. */
const PI_ACTION_IDS = [
	"install-relay",
	"status",
	"set-warp-mode",
	"recycle-warp",
	"set-wire-mode",
	"models",
	"refresh-session",
	"install-warp",
];

test("every action Pi's menu has is offered here, grouped in four sectors", () => {
	const offered = menuActions().map((action) => action.id);
	for (const id of PI_ACTION_IDS) {
		assert.ok(offered.includes(id), `${id} is in the shared model`);
	}
	const sections = menuSections();
	assert.deepEqual(
		sections.map((section) => section.label),
		["Relay", "WARP", "Red", "Sesión"],
		"the four sectors Pi shows, in the owner's order",
	);
	for (const section of sections) {
		assert.ok(section.items.length > 0, `${section.label} is never an empty dead end`);
	}
	assert.deepEqual(
		sections.flatMap((section) => section.items.map((item) => item.id)),
		ACTION_IDS,
		"every action lives in exactly one sector, in the model's order",
	);
});

test("the protocol is a choice between v1 and v2 in the shared model", () => {
	const action = menuAction("set-wire-mode");
	assert.ok(action, "the protocol is offered where every other action is");
	assert.equal(action.kind, "choice");
	assert.equal(action.field, "wireMode", "the key the relay reads");
	assert.deepEqual(action.choices.map((choice) => choice.value), ["v1", "v2"]);
	const labels = action.choices.map((choice) => choice.label);
	assert.equal(new Set(labels).size, labels.length, "no two values read the same");
	for (const choice of action.choices) {
		assert.ok(choice.label.length > choice.value.length, `${choice.value} is explained, not just named`);
	}
});

test("a valid protocol is written under wireMode and applies on the next request", async () => {
	for (const value of ["v1", "v2"]) {
		const writes = [];
		const result = await runMenuAction("set-wire-mode", {
			value,
			deps: { config: { write: async (patch) => (writes.push(patch), true) } },
		});
		assert.equal(result.ok, true, `${value} is a value a human can choose`);
		assert.deepEqual(writes, [{ wireMode: value }], `${value} goes to the shared key and nowhere else`);
		assert.match(result.lines.join("\n"), /sin reiniciar/, "and it takes effect without a restart");
	}
});

test("an invented protocol is refused and nothing is written", async () => {
	const writes = [];
	const result = await runMenuAction("set-wire-mode", {
		value: "v3",
		deps: { config: { write: async (patch) => (writes.push(patch), true) } },
	});
	assert.equal(result.ok, false);
	assert.equal(writes.length, 0, "an invalid value must not reach the configuration");
	assert.match(result.lines.join("\n"), /v1, v2/, "and the answer lists what is valid");
});

test("a failed protocol write is reported as a failure", async () => {
	const result = await runMenuAction("set-wire-mode", {
		value: "v2",
		deps: { config: { write: async () => false } },
	});
	assert.equal(result.ok, false);
	assert.match(result.lines.join("\n"), /no se pudo escribir/i);
});

test("the protocol lives in the bridge configuration and round-trips through it", async () => {
	mkdirSync(dirname(relay.BRIDGE_CONFIG_PATH()), { recursive: true });
	assert.equal(relay.writeBridgeConfig({ warpExitMode: "fifo" }), true, "a neighbour key is stored");
	for (const value of ["v2", "v1"]) {
		const result = await runMenuAction("set-wire-mode", { value });
		assert.equal(result.ok, true, `${value} is stored`);
		const stored = relay.readBridgeConfig();
		assert.equal(stored.wireMode, value, `${value} round-trips through the configuration`);
		assert.equal(stored.warpExitMode, "fifo", "and a neighbour key is not clobbered");
	}
});

test("models lists what the relay publishes, and repeats its refusal verbatim", async () => {
	const action = menuAction("models");
	assert.equal(action.kind, "info", "listing models asks nothing and changes nothing");

	const listed = await runMenuAction("models", {
		deps: {
			catalog: async () => ({
				models: [{ id: "modelo-a", name: "Modelo A" }, { id: "modelo-b" }],
				source: "relay /models",
			}),
		},
	});
	assert.equal(listed.ok, true);
	assert.match(listed.title, /2/, "the answer says how many there are");
	assert.deepEqual(listed.lines, ["modelo-a", "modelo-b"]);

	const refused = await runMenuAction("models", {
		deps: {
			catalog: async () => ({
				models: [],
				source: "relay /models",
				unavailable: "relay /models -> HTTP 503",
			}),
			publish: async () => 0,
		},
	});
	assert.equal(refused.ok, false);
	assert.deepEqual(refused.lines, ["relay /models -> HTTP 503"], "the relay's own words");
});

test("refreshing the session re-reads the catalog and never claims a refresh that failed", async () => {
	const action = menuAction("refresh-session");
	assert.equal(action.kind, "action");

	const refreshed = await runMenuAction("refresh-session", {
		deps: {
			refresh: async () => ({ models: [{ id: "modelo-a" }, { id: "modelo-b" }], source: "relay /models" }),
			publish: async () => 2,
		},
	});
	assert.equal(refreshed.ok, true);
	assert.match(refreshed.title, /2/, "the session now has two models");
	assert.match(refreshed.lines.join("\n"), /modelo-a/, "and names them");

	const unavailable = await runMenuAction("refresh-session", {
		deps: {
			refresh: async () => ({
				models: [],
				source: "relay /models",
				unavailable: "relay /models -> HTTP 503",
			}),
			publish: async () => 0,
		},
	});
	assert.equal(unavailable.ok, false);
	assert.match(unavailable.lines.join("\n"), /relay \/models -> HTTP 503/, "the relay's own reason");
	assert.match(unavailable.lines.join("\n"), /se mantiene la lista actual/i, "and what stayed in force");

	const empty = await runMenuAction("refresh-session", {
		deps: { refresh: async () => ({ models: [], source: "relay /models" }), publish: async () => 0 },
	});
	assert.equal(empty.ok, false, "an empty catalog is not a successful refresh");

	// Reading the catalog without republishing it is not a refreshed session.
	const unread = await runMenuAction("refresh-session", {
		deps: {
			refresh: async () => ({ models: [{ id: "modelo-a" }], source: "relay /models" }),
			publish: async () => false,
		},
	});
	assert.equal(unread.ok, false, "a catalog that never reached the session is not a refresh");
	assert.match(unread.lines.join("\n"), /republicar/i, "and it says what failed");
});

test("install/update relay materializes the script and says what it did", async () => {
	const action = menuAction("install-relay");
	assert.equal(action.kind, "action");
	assert.ok(action.confirm, "replacing the shared relay.mjs asks first");

	const cases = [
		["copied", /instalado/i],
		["replaced", /actualizado/i],
		["unchanged", /al día/i],
	];
	for (const [status, wording] of cases) {
		const result = await runMenuAction("install-relay", {
			deps: {
				materialize: async () => ({ status, path: "/tmp/x/relay.mjs" }),
				runtime: async () => ({ bunReady: true, binaryPresent: false }),
			},
		});
		assert.equal(result.ok, true, `${status} is a clean outcome`);
		assert.match(result.lines.join("\n"), /\/tmp\/x\/relay\.mjs/, "it names the file");
		assert.match(result.lines.join("\n"), wording, `${status} is worded honestly`);
	}

	const failed = await runMenuAction("install-relay", {
		deps: {
			materialize: async () => ({
				status: "failed",
				path: "/tmp/x/relay.mjs",
				reason: "the packaged relay.mjs is empty",
			}),
			runtime: async () => ({ bunReady: true, binaryPresent: false }),
		},
	});
	assert.equal(failed.ok, false);
	assert.deepEqual(failed.lines, ["the packaged relay.mjs is empty"], "the installer's own reason");
});

test("install/update relay reports cleanly when there is neither Bun nor a binary", async () => {
	const result = await runMenuAction("install-relay", {
		deps: {
			materialize: async () => ({ status: "copied", path: "/tmp/x/relay.mjs" }),
			runtime: async () => ({ bunReady: false, binaryPresent: false }),
		},
	});
	assert.equal(result.ok, false, "a script nothing can run is not dressed as success");
	assert.match(result.lines.join("\n"), /Bun/, "and it says what is missing");
	assert.match(result.lines.join("\n"), /no hay con qué ejecutarlo/, "and what it left behind");
});

test("install/update WARP reports the install or repeats the failure verbatim", async () => {
	const action = menuAction("install-warp");
	assert.equal(action.kind, "action");
	assert.ok(action.confirm, "replacing the proxy binary asks first");

	const installed = await runMenuAction("install-warp", {
		deps: {
			warpInstall: async () => ({ status: "installed", path: "/tmp/x/warp-minimal", tag: "v0.4.0" }),
		},
	});
	assert.equal(installed.ok, true);
	assert.match(installed.lines.join("\n"), /\/tmp\/x\/warp-minimal/);
	assert.match(installed.lines.join("\n"), /v0\.4\.0/);

	const same = await runMenuAction("install-warp", {
		deps: { warpInstall: async () => ({ status: "same-build", tag: "v0.4.0" }) },
	});
	assert.equal(same.ok, true, "the published build is already installed");
	assert.match(same.title, /al día/i);

	const failed = await runMenuAction("install-warp", {
		deps: { warpInstall: async () => ({ status: "failed", reason: "warp-minimal checksum mismatch" }) },
	});
	assert.equal(failed.ok, false);
	assert.deepEqual(failed.lines, ["warp-minimal checksum mismatch"], "the installer's own words");
});

test("each new action refuses cleanly when its dependency is absent", async () => {
	const cases = [
		["set-wire-mode", "config"],
		["set-warp-max-exits", "config"],
		["set-warp-pool-size", "warpConfig"],
		["models", "catalog"],
		["refresh-session", "refresh"],
		["install-relay", "materialize"],
		["install-warp", "warpInstall"],
	];
	for (const [id, dependency] of cases) {
		const result = await runMenuAction(id, { value: "v2", deps: {} });
		assert.equal(result.ok, false, `${id} fails toward silence`);
		assert.equal(result.title, "Acción no disponible");
		assert.match(result.lines.join("\n"), new RegExp(dependency), `${id} names the collaborator it lacks`);
	}
	// The publisher is the second collaborator refresh-session cannot invent.
	const noPublisher = await runMenuAction("refresh-session", {
		deps: { refresh: async () => ({ models: [{ id: "modelo-a" }], source: "relay /models" }) },
	});
	assert.equal(noPublisher.ok, false);
	assert.match(noPublisher.lines.join("\n"), /publish/, "it names the publisher it lacks");

	const noRuntime = await runMenuAction("install-relay", {
		deps: { materialize: async () => ({ status: "copied", path: "/tmp/x/relay.mjs" }) },
	});
	assert.equal(noRuntime.ok, false, "a materialized script nobody can run is still refused honestly");
	assert.equal(noRuntime.title, "Acción no disponible");
	assert.match(noRuntime.lines.join("\n"), /runtime/);
});

test("a dependency that throws is reported, never propagated", async () => {
	const result = await runMenuAction("models", {
		deps: {
			catalog: async () => {
				throw new Error("socket hang up");
			},
		},
	});
	assert.equal(result.ok, false);
	assert.deepEqual(result.lines, ["socket hang up"]);
});

// ---------------------------------------------------------------------------
// The two WARP settings the panel also exposes: exit cap and proxy pool
// ---------------------------------------------------------------------------

function fakeTuningConfig(stored, writes = []) {
	return {
		async read() {
			return stored;
		},
		async write(patch) {
			writes.push(patch);
			return true;
		},
	};
}

test("the exit cap and the proxy pool are input actions in the WARP sector", () => {
	for (const id of ["set-warp-max-exits", "set-warp-pool-size"]) {
		const action = menuAction(id);
		assert.equal(action.kind, "input");
		assert.equal(action.min, 1);
		assert.equal(action.max, 64);
		assert.ok(action.description.length > 0);
		assert.ok(
			menuSections()
				.find((section) => section.id === "warp")
				.items.some((item) => item.id === id),
			`${id} lives in the WARP sector`,
		);
	}
	assert.equal(menuAction("set-warp-max-exits").field, "warpMaxExits");
	assert.equal(menuAction("set-warp-pool-size").field, "warpPoolSize");
});

test("a valid exit cap is written under warpMaxExits and applies on the next request", async () => {
	const writes = [];
	const result = await runMenuAction("set-warp-max-exits", {
		value: "3",
		deps: { config: fakeTuningConfig({}, writes) },
	});
	assert.equal(result.ok, true);
	assert.deepEqual(writes, [{ warpMaxExits: 3 }]);
	assert.match(result.title, /3/);
	assert.match(result.lines.join("\n"), /próxima petición/);
});

test("an exit cap that is not a whole count in 1..64 is refused and nothing is written", async () => {
	for (const bad of [0, 65, 2.5, "abc", "", null, undefined, -1]) {
		const writes = [];
		const result = await runMenuAction("set-warp-max-exits", {
			value: bad,
			deps: { config: fakeTuningConfig({}, writes) },
		});
		assert.equal(result.ok, false, `${JSON.stringify(bad)} is not a cap`);
		assert.deepEqual(writes, [], "nothing changed");
	}
});

test("a valid pool size goes through the proxy config writer and reports its answer", async () => {
	const calls = [];
	const sentinel = {
		ok: true,
		title: "Pool del proxy WARP en 5",
		lines: ["Se aplica cuando el proxy WARP reinicie (o arranque)."],
	};
	const result = await runMenuAction("set-warp-pool-size", {
		value: 5,
		deps: {
			warpConfig: {
				write: async (size) => {
					calls.push(size);
					return sentinel;
				},
				read: async () => undefined,
			},
		},
	});
	assert.deepEqual(calls, [5]);
	assert.equal(result, sentinel, "the writer's own words reach the human");
});

test("a pool size outside 1..64 is refused before the writer is called", async () => {
	let called = 0;
	for (const bad of [0, 65, "x", 1.5]) {
		const result = await runMenuAction("set-warp-pool-size", {
			value: bad,
			deps: {
				warpConfig: {
					write: async () => {
						called++;
						return { ok: true, title: "x", lines: [] };
					},
				},
			},
		});
		assert.equal(result.ok, false);
		assert.equal(result.title, "Tamaño de pool inválido");
	}
	assert.equal(called, 0, "a refused value never reaches the writer");
});

test("the input actions report the value in force through the same seam", async () => {
	const max = await menuInput("set-warp-max-exits", { deps: { config: fakeTuningConfig({ warpMaxExits: 6 }) } });
	assert.equal(max.value, 6);
	assert.match(max.title, /actual: 6/);
	assert.equal(max.placeholder, "1..64");

	const pool = await menuInput("set-warp-pool-size", {
		deps: { warpConfig: { read: async () => 4, write: async () => true } },
	});
	assert.equal(pool.value, 4);

	const unset = await menuInput("set-warp-max-exits", { deps: { config: fakeTuningConfig({}) } });
	assert.equal(unset.value, undefined, "absent is absent, not zero");
	assert.match(unset.title, /sin configurar/);

	assert.equal(await menuInput("status"), undefined, "an action that is not an input has no input state");
});

test("both settings round-trip through the real stores of the scratch home", async () => {
	const max = await runMenuAction("set-warp-max-exits", { value: 2 });
	assert.equal(max.ok, true);
	assert.equal(relay.readBridgeConfig().warpMaxExits, 2);
	assert.equal((await menuInput("set-warp-max-exits")).value, 2);

	const warpFile = relay.warpConfigPath();
	mkdirSync(dirname(warpFile), { recursive: true });
	const { readFileSync, writeFileSync } = await import("node:fs");
	writeFileSync(warpFile, JSON.stringify({ listen: "127.0.0.1:8789", pool_size: 1 }));

	const pool = await runMenuAction("set-warp-pool-size", { value: 3 });
	assert.equal(pool.ok, true, "the core writer is the default collaborator");
	const stored = JSON.parse(readFileSync(warpFile, "utf8"));
	assert.equal(stored.pool_size, 3);
	assert.equal(stored.listen, "127.0.0.1:8789", "other proxy keys are preserved");
	assert.equal((await menuInput("set-warp-pool-size")).value, 3);
});

test("the menu hands out the panel URL and opens it without ever throwing", async () => {
	assert.equal(PANEL_PATH, "/panel");
	assert.match(panelUrl(), /^http:\/\/127\.0\.0\.1:\d+\/panel$/);
	assert.equal(panelUrl(9999), "http://127.0.0.1:9999/panel");
	assert.deepEqual(panelOpener("http://x/panel", "linux"), { command: "xdg-open", args: ["http://x/panel"] });
	assert.deepEqual(panelOpener("http://x/panel", "darwin"), { command: "open", args: ["http://x/panel"] });
	assert.deepEqual(panelOpener("http://x/panel", "win32"), {
		command: "cmd",
		args: ["/c", "start", "", "http://x/panel"],
	});

	const calls = [];
	const spawned = await openPanel("http://127.0.0.1:8788/panel", {
		platform: "linux",
		spawn: (command, args, options) => {
			calls.push({ command, args, options });
			return {
				on() {},
				unref() {
					calls.push("unref");
				},
			};
		},
	});
	assert.equal(spawned.ok, true);
	assert.match(spawned.lines.join("\n"), /http:\/\/127\.0\.0\.1:8788\/panel/);
	assert.equal(calls[0].command, "xdg-open");
	assert.equal(calls[0].options.detached, true);
	assert.equal(calls[1], "unref");

	const failed = await openPanel("http://127.0.0.1:8788/panel", {
		platform: "linux",
		spawn: () => {
			throw new Error("no opener");
		},
	});
	assert.equal(failed.ok, false);
	assert.match(failed.lines.join("\n"), /http:\/\/127\.0\.0\.1:8788\/panel/, "the link is still handed over");
});

test("the watchdog is a choice in the shared model and toggling keeps the stored model and interval", async () => {
	const action = menuAction("set-watchdog");
	assert.ok(action, "a host finds the watchdog where it finds every other action");
	assert.equal(action.kind, "choice");
	assert.deepEqual(
		action.choices.map((choice) => choice.value),
		["on", "off"],
	);
	const writes = [];
	const on = await runMenuAction("set-watchdog", {
		value: "on",
		deps: { config: fakeConfig({ watchdog: { enabled: false, intervalSeconds: 15, model: "m1" } }, writes) },
	});
	assert.equal(on.ok, true);
	assert.deepEqual(writes, [{ watchdog: { enabled: true, intervalSeconds: 15, model: "m1" } }]);
	const off = await runMenuAction("set-watchdog", {
		value: "off",
		deps: { config: fakeConfig({}, writes) },
	});
	assert.equal(off.ok, true);
	assert.deepEqual(writes[1], { watchdog: { enabled: false, intervalSeconds: 60, model: "" } });
	const bad = await runMenuAction("set-watchdog", {
		value: "maybe",
		deps: { config: fakeConfig({}, writes) },
	});
	assert.equal(bad.ok, false);
	assert.equal(writes.length, 2, "an invalid value must not reach the configuration");
});
