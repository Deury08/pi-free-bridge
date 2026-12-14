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
import { COMMAND, actionOptions, openMenu, planFor, plugin, toastFor } from "../src/tui.js";

/** A context that records what the plugin asks the host to register. */
function fakeContext() {
	const layers = [];
	const toasts = [];
	const dialogs = [];
	const selectAnswers = [];
	const confirmAnswers = [];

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

	return { context, layers, toasts, dialogs, selectAnswers, confirmAnswers };
}

test("opencode gets one command, in the palette and on the slash menu", async () => {
	const { context, layers } = fakeContext();
	assert.equal(typeof plugin.setup, "function", "the entrypoint is a plugin definition");
	assert.equal(plugin.id.startsWith("pi-free-bridge"), true, "and it names itself");

	await plugin.setup(context);
	assert.equal(layers.length, 1, "exactly one keymap layer is owned");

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
