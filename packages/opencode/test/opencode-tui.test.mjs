// The opencode TUI entrypoint: does opencode get the bridge's menu, and does it
// behave like the model it renders?
//
// A plain node test cannot boot the TUI runtime, so the interactive sequence is
// driven through the two seams the module exposes: the command the keymap layer
// registers, and an injected runner standing in for core/menu.mjs. Everything
// asserted here is the real decision logic — which dialog opens, in what order,
// and what reaches the toast — never a mock of it.

import assert from "node:assert/strict";
import test from "node:test";

import { ACTION_IDS, menuAction } from "../../../core/menu.mjs";
import { COMMAND, PANEL_OPTION, actionOptions, menuOptions, openMenu, planFor, plugin, toastFor } from "../src/tui.js";

/** A context that records what the plugin asks the host to register. */
function fakeContext() {
	const layers = [];
	const toasts = [];
	const dialogs = [];
	const selectAnswers = [];
	const confirmAnswers = [];
	const promptAnswers = [];

	const ui = {
		dialog: {
			async select(options) {
				dialogs.push(options);
				return selectAnswers.shift();
			},
			async confirm(options) {
				dialogs.push(options);
				return confirmAnswers.shift();
			},
			async prompt(options) {
				dialogs.push(options);
				return promptAnswers.shift();
			},
		},
		toast: {
			show(options) {
				toasts.push(options);
			},
		},
	};

	const context = {
		ui,
		keymap: {
			layer(input) {
				layers.push(input());
			},
		},
	};

	return { context, layers, toasts, dialogs, selectAnswers, confirmAnswers, promptAnswers };
}

test("opencode gets one command, in the palette and on the slash menu", async () => {
	const { context, layers } = fakeContext();
	assert.equal(typeof plugin.setup, "function", "the entrypoint is a plugin definition");
	// The id must NOT be the directory/package name or start with it: measured on
	// opencode 2.5.1, a TUI plugin in plugins/pi-free-bridge/ whose id is
	// "pi-free-bridge" or "pi-free-bridge.relay-menu" is imported and its setup()
	// is never called. A distinct id like this one is loaded and registered.
	assert.equal(plugin.id, "pfb.relay-menu", "a distinct id, not the plugin directory name");

	await plugin.setup(context);
	assert.equal(layers.length, 1, "exactly one keymap layer is owned");
	// opencode 2.5.1 leaves its prompt outside the default ("base") mode: a layer
	// without an explicit global mode registers but slash completion and the palette
	// ignore it, so /free-bridge answers "No matching commands".
	assert.equal(layers[0].mode, "global", "the layer must be global or the prompt never sees it");

	const commands = layers[0].commands;
	assert.equal(commands.length, 1, "and it carries exactly one command");
	const [command] = commands;
	assert.equal(command.palette, true, "the command shows up in the palette");
	assert.equal(command.slash.name, COMMAND.slash.name, "and answers the slash name");
	assert.equal(command.slash.name, "free-bridge", "which is /free-bridge, the same word as Pi");
	assert.ok(command.slash.aliases.includes("relay"), "and keeps /relay as an alias");
	assert.equal(typeof command.run, "function", "and it can be dispatched");
});

test("every action of the shared model is reachable from the dialog", () => {
	const offered = actionOptions().map((option) => option.value);
	assert.deepEqual(offered, ACTION_IDS, "the dialog offers the model's actions, in its order");
	for (const option of actionOptions()) {
		assert.equal(typeof option.title, "string");
		assert.notEqual(option.title.length, 0, "an option without a label is invisible");
	}
});

test("choosing an action runs it and reports the relay's own words", async () => {
	const { context, toasts, selectAnswers } = fakeContext();
	const seen = [];
	const run = async (id) => {
		seen.push(id);
		return { ok: true, title: "Relay", lines: ["escuchando en 8788", "WARP: auto"] };
	};

	selectAnswers.push("status");
	await openMenu(context.ui, run);

	assert.deepEqual(seen, ["status"], "the chosen action is the one executed");
	assert.equal(toasts.length, 1, "and it reports once");
	assert.equal(toasts[0].title, "Relay");
	assert.equal(toasts[0].message, "escuchando en 8788\nWARP: auto", "verbatim, one line each");
});

test("a refusal keeps the relay's words and is shown as an error", async () => {
	const { context, toasts, selectAnswers } = fakeContext();
	const refusal = {
		ok: false,
		title: "WARP no disponible",
		lines: ["No hay binario en ~/.free-bridge/bin/warp-minimal."],
	};

	selectAnswers.push("diagnose");
	await openMenu(context.ui, async () => refusal);

	assert.equal(toasts[0].variant, "error", "a refusal is not dressed as success");
	assert.equal(toasts[0].title, "WARP no disponible");
	assert.equal(toasts[0].message, "No hay binario en ~/.free-bridge/bin/warp-minimal.");
});

test("recycling asks with the action's own confirmation, and a no runs nothing", async () => {
	const plan = planFor("recycle-warp");
	assert.equal(plan.kind, "confirm");
	assert.equal(plan.text, menuAction("recycle-warp").confirm, "the text is the model's, not ours");

	const { context, toasts, selectAnswers, confirmAnswers } = fakeContext();
	const seen = [];
	selectAnswers.push("recycle-warp");
	confirmAnswers.push(false);
	await openMenu(context.ui, async (id) => {
		seen.push(id);
		return { ok: true, title: "x", lines: [] };
	});

	assert.deepEqual(seen, [], "declining must not touch the relay");
	assert.equal(toasts.length, 0, "and must not report an outcome");
});

test("the warp mode is chosen from the action's own choices", async () => {
	const plan = planFor("set-warp-mode");
	assert.equal(plan.kind, "choose");
	const modes = plan.choices.map((choice) => choice.value);
	assert.equal(modes.length, 3, "off, auto and on");
	assert.deepEqual([...modes].sort(), ["auto", "off", "on"]);

	const { context, dialogs, selectAnswers } = fakeContext();
	const seen = [];
	selectAnswers.push("set-warp-mode", "on");
	await openMenu(context.ui, async (id, options) => {
		seen.push([id, options?.value]);
		return { ok: true, title: "Modo", lines: ["WARP: on"] };
	});

	assert.equal(dialogs.length, 2, "one dialog to pick the action, one to pick the mode");
	assert.deepEqual(seen, [["set-warp-mode", "on"]], "the chosen mode reaches the action");
});

test("escaping a dialog runs nothing at all", async () => {
	const { context, toasts } = fakeContext();
	let ran = false;
	await openMenu(context.ui, async () => {
		ran = true;
		return { ok: true, title: "x", lines: [] };
	});
	assert.equal(ran, false, "no selection, no action");
	assert.equal(toasts.length, 0);
});

test("a toast without lines is still a valid toast", () => {
	const toast = toastFor({ ok: true, title: "Listo", lines: [] });
	assert.equal(toast.message, "");
	assert.equal(toast.variant, "info");
});

test("the warp exit mode is offered, and the dialog marks the stored value", async () => {
	const offered = actionOptions().map((option) => option.value);
	assert.ok(offered.includes("set-warp-exit-mode"), "opencode shows the exit mode with no new UI");

	const { context, dialogs, selectAnswers } = fakeContext();
	selectAnswers.push("set-warp-exit-mode", "fifo");
	const seen = [];
	await openMenu(
		context.ui,
		async (id, options) => {
			seen.push([id, options?.value]);
			return { ok: true, title: "Reparto", lines: ["listo"] };
		},
		{ config: { read: async () => ({ warpExitMode: "parallel" }) } },
	);

	const exitDialog = dialogs[1];
	assert.deepEqual(
		exitDialog.options.map((option) => option.value),
		["default", "fifo", "parallel"],
		"the three values, in the model's order",
	);
	assert.deepEqual(
		exitDialog.options.filter((option) => option.title.includes("(actual)")).map((option) => option.value),
		["parallel"],
		"the stored value is the one marked current",
	);
	assert.match(exitDialog.title, /parallel/, "and the dialog says what the value is before anything is picked");
	assert.deepEqual(seen, [["set-warp-exit-mode", "fifo"]], "the chosen value reaches the action");
});

test("with nothing stored, opencode marks default as the current exit mode", async () => {
	const { context, dialogs, selectAnswers } = fakeContext();
	selectAnswers.push("set-warp-exit-mode", "default");
	await openMenu(context.ui, async () => ({ ok: true, title: "x", lines: [] }), {
		config: { read: async () => ({}) },
	});

	const exitDialog = dialogs[1];
	assert.deepEqual(
		exitDialog.options.filter((option) => option.title.includes("(actual)")).map((option) => option.value),
		["default"],
		"never an empty selection",
	);
});

// ---------------------------------------------------------------------------
// Parity with Pi's eight entries (S2, S3, S4, S6)
// ---------------------------------------------------------------------------

/** The eight rows Pi's `MENU_ITEMS` carries, with the affordance each declares. */
const PI_ACTIONS = [
	{ id: "install-relay", kind: "action" },
	{ id: "status", kind: "info" },
	{ id: "set-warp-mode", kind: "choice" },
	{ id: "recycle-warp", kind: "action" },
	{ id: "set-wire-mode", kind: "choice" },
	{ id: "models", kind: "info" },
	{ id: "refresh-session", kind: "action" },
	{ id: "install-warp", kind: "action" },
];

test("opencode offers every action Pi's menu has, with its own affordance", () => {
	const offered = actionOptions();
	const ids = offered.map((option) => option.value);
	for (const { id, kind } of PI_ACTIONS) {
		assert.ok(ids.includes(id), `${id} reaches the opencode dialog`);
		assert.equal(menuAction(id).kind, kind, `${id} has the affordance the dialog renders`);
		const option = offered.find((candidate) => candidate.value === id);
		assert.ok(option.title.length > 0, `${id} has a readable label`);
		assert.ok(option.description.length > 0, `${id} explains itself in the dialog`);
	}
	assert.deepEqual(
		menuAction("set-wire-mode").choices.map((choice) => choice.value),
		["v1", "v2"],
		"the protocol offers the two values Pi offers",
	);
});

test("the protocol is chosen in the dialog and reaches the action", async () => {
	const plan = planFor("set-wire-mode");
	assert.equal(plan.kind, "choose");
	assert.deepEqual(
		plan.choices.map((choice) => choice.value),
		["v1", "v2"],
		"both protocols, in the model's order",
	);
	for (const choice of plan.choices) assert.ok(choice.title.length > 0, "each value has a readable label");

	const { context, dialogs, selectAnswers, toasts } = fakeContext();
	const writes = [];
	selectAnswers.push("set-wire-mode", "v2");
	await openMenu(context.ui, undefined, {
		config: { write: async (patch) => (writes.push(patch), true) },
	});

	assert.equal(dialogs.length, 2, "one dialog to pick the action, one to pick the protocol");
	assert.deepEqual(
		dialogs[1].options.map((option) => option.value),
		["v1", "v2"],
		"the dialog lists the model's values",
	);
	assert.deepEqual(writes, [{ wireMode: "v2" }], "the chosen protocol reaches the injected writer");
	assert.equal(toasts.length, 1);
	assert.equal(toasts[0].title, "Protocolo: v2");
	assert.equal(toasts[0].variant, "info");
});

test("the install actions ask with their own words, and a no installs nothing", async () => {
	for (const id of ["install-relay", "install-warp"]) {
		const plan = planFor(id);
		assert.equal(plan.kind, "confirm", `${id} asks before touching anything`);
		assert.equal(plan.text, menuAction(id).confirm, "the text is the model's, not ours");
	}

	const { context, toasts, selectAnswers, confirmAnswers } = fakeContext();
	let installed = 0;
	selectAnswers.push("install-relay");
	confirmAnswers.push(false);
	await openMenu(context.ui, undefined, {
		materialize: async () => (installed++, { status: "copied", path: "/tmp/x/relay.mjs" }),
		runtime: async () => ({ bunReady: true, binaryPresent: false }),
	});
	assert.equal(installed, 0, "declining installs nothing");
	assert.equal(toasts.length, 0, "and reports no outcome");
});

test("installing the relay from the dialog reaches the injected installer", async () => {
	const { context, selectAnswers, confirmAnswers, toasts } = fakeContext();
	const seen = [];
	selectAnswers.push("install-relay");
	confirmAnswers.push(true);
	await openMenu(context.ui, undefined, {
		materialize: async () => {
			seen.push("materialize");
			return { status: "replaced", path: "/tmp/x/relay.mjs" };
		},
		runtime: async () => ({ bunReady: true, binaryPresent: false }),
	});
	assert.deepEqual(seen, ["materialize"], "the confirmation is what lets the install run");
	assert.equal(toasts.length, 1);
	assert.equal(toasts[0].variant, "info");
	assert.equal(toasts[0].title, "Relay actualizado");
});

test("models and refreshing the session report what the relay answered", async () => {
	const listed = fakeContext();
	listed.selectAnswers.push("models");
	await openMenu(listed.context.ui, undefined, {
		catalog: async () => ({ models: [{ id: "modelo-a" }], source: "relay /models" }),
	});
	assert.equal(listed.toasts[0].title, "Modelos (1)");
	assert.equal(listed.toasts[0].message, "modelo-a");

	const refreshed = fakeContext();
	refreshed.selectAnswers.push("refresh-session");
	await openMenu(refreshed.context.ui, undefined, {
		refresh: async () => ({ models: [{ id: "modelo-a" }, { id: "modelo-b" }], source: "relay /models" }),
		publish: async () => 2,
	});
	assert.match(refreshed.toasts[0].title, /2 modelos/);
	assert.equal(refreshed.toasts[0].message, "modelo-a, modelo-b", "verbatim, the ids the relay published");
});

test("an action whose dependency is absent shows a refusal toast, never an exception", async () => {
	const { context, selectAnswers, confirmAnswers, toasts } = fakeContext();
	selectAnswers.push("install-warp");
	confirmAnswers.push(true);
	await openMenu(context.ui, undefined, {});
	assert.equal(toasts.length, 1);
	assert.equal(toasts[0].variant, "error", "a refusal is not dressed as success");
	assert.equal(toasts[0].title, "Acción no disponible");
	assert.match(toasts[0].message, /warpInstall/);
});

// ---------------------------------------------------------------------------
// The WARP settings the panel also exposes, and the panel link below the menu
// ---------------------------------------------------------------------------

test("the dialog lists the panel link below every action", () => {
	const options = menuOptions();
	assert.deepEqual(
		options.slice(0, -1).map((option) => option.value),
		ACTION_IDS,
		"the actions come first, in the model's order",
	);
	const last = options[options.length - 1];
	assert.equal(last.value, PANEL_OPTION);
	assert.match(last.title, /^Panel web: http:\/\/127\.0\.0\.1:\d+\/panel$/);
	assert.ok(last.description.length > 0);
	assert.ok(!ACTION_IDS.includes(PANEL_OPTION), "the link is not an action id");
});

test("choosing the panel link opens the browser and reports the URL", async () => {
	const { context, toasts, selectAnswers } = fakeContext();
	selectAnswers.push(PANEL_OPTION);
	const calls = [];
	const deps = {
		panel: {
			platform: "linux",
			spawn: (command, args, options) => {
				calls.push({ command, args, options });
				return { on() {}, unref() {} };
			},
		},
	};
	const seen = [];
	await openMenu(
		context.ui,
		async (id) => {
			seen.push(id);
			return { ok: true, title: "x", lines: [] };
		},
		deps,
	);
	assert.deepEqual(seen, [], "the link never reaches the action runner");
	assert.equal(calls[0].command, "xdg-open");
	assert.match(toasts[0].message, /http:\/\/127\.0\.0\.1:\d+\/panel/, "the URL stays visible to copy");
});

test("an input action opens a prompt with the value in force and sends what was typed", async () => {
	const plan = planFor("set-warp-max-exits");
	assert.equal(plan.kind, "prompt");
	const { context, dialogs, toasts, selectAnswers, promptAnswers } = fakeContext();
	selectAnswers.push("set-warp-max-exits");
	promptAnswers.push("6");
	const seen = [];
	const run = async (id, options) => {
		seen.push([id, options.value]);
		return {
			ok: true,
			title: "Tope de salidas WARP: 6",
			lines: ["Guardado. El relay lo toma en la próxima petición, sin reiniciar."],
		};
	};
	await openMenu(context.ui, run, {
		config: { read: async () => ({ warpMaxExits: 2 }), write: async () => true },
	});
	const promptDialog = dialogs[1];
	assert.match(promptDialog.title, /actual: 2/, "the prompt shows what the store already holds");
	assert.equal(promptDialog.value, "2");
	assert.equal(promptDialog.placeholder, "1..64");
	assert.deepEqual(seen, [["set-warp-max-exits", "6"]], "the typed value reaches the model");
	assert.equal(toasts[0].title, "Tope de salidas WARP: 6");
});

test("escaping the number prompt runs nothing", async () => {
	const { context, toasts, selectAnswers, promptAnswers } = fakeContext();
	selectAnswers.push("set-warp-pool-size");
	promptAnswers.push(undefined);
	const seen = [];
	await openMenu(
		context.ui,
		async (id) => {
			seen.push(id);
			return { ok: true, title: "x", lines: [] };
		},
		{ warpConfig: { read: async () => 3, write: async () => ({ ok: true, title: "x", lines: [] }) } },
	);
	assert.deepEqual(seen, []);
	assert.equal(toasts.length, 0);
});
