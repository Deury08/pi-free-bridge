/**
 * opencode has no menu of its own, so this is where the bridge gets one.
 *
 * The commands come from `core/menu.mjs`, the same shared action model Pi's
 * `/free-bridge` menu and CPAMC's panel render. This file adds no behaviour of
 * its own: it asks the model for the actions, shows them in a dialog, and
 * reports what the action returned. A refusal keeps the relay's own words.
 *
 * The TUI is discovered by directory, with the entrypoint resolved by filename,
 * so this file has to sit next to `index.js` and be named `tui.js`. The plugin
 * id below is registered by the sibling module; TUI plugins declare only an id
 * and a setup function.
 *
 * @see https://opencode.ai/docs/plugins
 */

import { menu } from "./core.mjs";

const { menuActions, menuAction, menuChoice, menuInput, openPanel, panelUrl, runMenuAction } = menu;

/** The slash command and palette entry, in one place so the test can pin it.
 *  The name matches Pi's `free-bridge` command: the same word opens the same
 *  menu in both hosts, which is the whole point of the shared action model.
 *  `relay` stays as an alias so anyone who learned the old spelling keeps it. */
export const COMMAND = {
	id: "pi-free-bridge.relay",
	title: "Puente",
	description:
		"Instalar y actualizar relay y WARP, estado, modos de WARP y reparto de salidas, protocolo, reciclar WARP, modelos, refrescar sesión y diagnóstico",
	group: "Pi Free Bridge",
	slash: { name: "free-bridge", aliases: ["relay"] },
};

/** Turn the action model into dialog options. Pure, so it can be tested without
 *  a terminal: the TUI's own dialog renders these and nothing else. */
export function actionOptions(actions = menuActions()) {
	return actions.map((action) => ({
		title: action.label ?? action.title ?? action.id,
		value: action.id,
		description: action.hint ?? action.description,
	}));
}

/** The dialog row that opens the web panel in a browser. It sits below the
 *  actions, never inside a sector, and its value is not an action id. */
export const PANEL_OPTION = "open-panel-link";
export function panelOption(url = panelUrl()) {
	return {
		title: `Panel web: ${url}`,
		value: PANEL_OPTION,
		description: "Abrir el panel en el navegador",
	};
}

/** Everything the first dialog lists: the shared actions, then the panel link. */
export function menuOptions(actions = menuActions(), url = panelUrl()) {
	return [...actionOptions(actions), panelOption(url)];
}

/** Turn one action's values into dialog options. The value in force is marked
 *  from the model's own flag, so the dialog says which one is current without
 *  this file keeping an opinion about it. Pure, for the same reason as above. */
export function choiceOptions(choices) {
	return choices.map((choice) => {
		const label = choice.label ?? choice.title ?? String(choice.value ?? choice);
		return {
			title: choice.current ? `${label} (actual)` : label,
			value: String(choice.value ?? choice),
			description: choice.description,
		};
	});
}

/**
 * What to do once an action is chosen. Pure for the same reason: the branches
 * are the whole decision, and a confirmation or a mode choice must come from the
 * action itself, never from this file.
 *
 * @returns {{kind: "confirm", text: string} | {kind: "choose", title: string, choices: Array<{title: string, value: string}>} | {kind: "prompt", title: string, description?: string} | {kind: "run", value?: string}}
 */
export function planFor(id, actions = menuActions()) {
	const action = menuAction(id) ?? actions.find((candidate) => candidate.id === id);
	if (!action) return { kind: "run" };
	if (action.kind === "choice") {
		return {
			kind: "choose",
			title: action.confirm ?? action.label ?? action.id,
			choices: choiceOptions(action.choices ?? []),
		};
	}
	if (action.kind === "input") {
		return {
			kind: "prompt",
			title: action.label ?? action.id,
			description: action.description,
		};
	}
	if (action.confirm) return { kind: "confirm", text: action.confirm };
	return { kind: "run" };
}

/** Render a result as a toast. The title and lines are the relay's, verbatim. */
export function toastFor(result) {
	return {
		title: result.title,
		message: (result.lines ?? []).join("\n"),
		variant: result.ok ? "info" : "error",
		duration: 8000,
	};
}

/** The interactive menu: choose an action, confirm or pick a mode, report back.
 *  `run` is injectable so the whole sequence can be driven without a relay, and
 *  `deps` is forwarded to the model so a value and a write reach the same
 *  configuration accessor — a test passes its own, a host passes none. */
export async function openMenu(ui, run = runMenuAction, deps = undefined) {
	const id = await ui.dialog.select({
		title: "Puente Pi Free Bridge",
		placeholder: "Elegí una acción",
		options: menuOptions(),
	});
	if (!id) return;

	// The bottom row is the panel link, not an action: it opens the panel in the
	// browser and reports the URL either way, so headless machines still get a
	// link to copy.
	if (id === PANEL_OPTION) {
		ui.toast.show(toastFor(await openPanel(undefined, deps?.panel)));
		return;
	}

	const plan = planFor(id);
	if (plan.kind === "confirm") {
		const yes = await ui.dialog.confirm({ title: "Confirmar", message: plan.text });
		if (!yes) return;
	}

	let value;
	if (plan.kind === "prompt") {
		// Same read-before-prompt as the choice branch: the prompt shows the value
		// in force from the model's own accessor.
		const input = await menuInput(id, { deps });
		value = await ui.dialog.prompt({
			title: input?.title ?? plan.title,
			description: plan.description,
			placeholder: input?.placeholder ?? "1..64",
			value: input?.value === undefined ? undefined : String(input.value),
		});
		if (value === undefined) return;
	}
	if (plan.kind === "choose") {
		// Which value is in force is the model's to report: `menuChoice` reads it
		// through the same accessor the write uses. Without it the dialog would list
		// the values and hide the one that is selected right now.
		const choice = await menuChoice(id, { deps });
		value = await ui.dialog.select({
			title: choice?.title ?? plan.title,
			placeholder: "Elegí un valor",
			options: choice ? choiceOptions(choice.choices) : plan.choices,
		});
		if (value === undefined) return;
	}

	// The same `deps` reach the read above and the action below, so a host (and a
	// test) hands its collaborators over once and the value it chose and the write
	// it causes go through the same door.
	ui.toast.show(toastFor(await run(id, { value, deps })));
}

export const plugin = {
	id: "pfb.relay-menu",
	async setup(context) {
		context.keymap.layer(() => ({
			// S: opencode 2.5.1 keeps the prompt out of the default ("base") mode, so a
			// layer without an explicit mode registers (keymap.commands() lists it) while
			// slash completion and the palette ignore it. Measured: mode "global" makes
			// the command reachable from the prompt.
			mode: "global",
			commands: [
				{
					id: COMMAND.id,
					title: COMMAND.title,
					description: COMMAND.description,
					group: COMMAND.group,
					palette: true,
					slash: { ...COMMAND.slash },
					run: () => {
						void openMenu(context.ui);
					},
				},
			],
		}));
	},
};

export default plugin;
