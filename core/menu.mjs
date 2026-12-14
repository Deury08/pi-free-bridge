// The menu the hosts share.
//
// Pi has its own UI (`/free-bridge`, by sectors). opencode has a TUI plugin
// surface and CPAMC has its own interface, so the *model* of what can be done
// lives here once and each host renders it its own way. This module knows which
// actions exist, what they are called, and what each one reports; it does not
// know how a host draws a list.
//
// What is deliberately absent: installing or updating binaries. In a container
// the binary is the image, and on a host that is Pi's job — the only surface
// that asks before touching a running proxy. Everything here is read-only except
// recycling WARP and choosing a mode, and both answer with what the relay said.
import { existsSync, readFileSync } from "node:fs";
import { API_KEY, RELAY_PORT, recycleWarp, relayBaseUrl, relayStatus } from "./control.mjs";
import { WARP_MODES, normalizeWarpMode } from "./relay.mjs";

/** The actions any host may offer, in the order they make sense to a human. */
export const ACTION_IDS = ["status", "recycle-warp", "set-warp-mode", "set-warp-exit-mode", "diagnose"];

/** Which WARP exit serves a request (exit-selection-modes). Two different keys,
 *  and confusing them is a defect: `warpMode` is *whether* WARP is used
 *  (`off`/`auto`/`on`), `warpExitMode` is *which* of the WARP exits is named in
 *  each attempt. The order below is the order a human reads them in, and
 *  `default` is a real value — the behaviour of today — not the absence of one. */
export const WARP_EXIT_MODES = ["default", "fifo", "parallel"];

/** What each value means, in the words a human selects with. */
const WARP_EXIT_MODE_LABELS = {
	default: "default — como hoy: siempre la primera salida sana",
	fifo: "fifo — agota la primera salida antes de pasar a la siguiente",
	parallel: "parallel — alterna, dos peticiones seguidas no salen por la misma",
};

/** The value an absent, empty or unrecognised key stands for: today's relay. */
export const DEFAULT_WARP_EXIT_MODE = "default";

/** @returns {string | undefined} the normalized value, or undefined. Same shape as
 *  `normalizeWarpMode`, so the two keys are read the same way. */
export function normalizeWarpExitMode(value) {
	const mode = String(value ?? "").trim().toLowerCase();
	return WARP_EXIT_MODES.includes(mode) ? mode : undefined;
}

/** What the configuration selects, and whether it selected anything at all.
 *  "Never chose" and "chose default" both render `default`, and a reader is
 *  still entitled to tell them apart. */
function storedWarpExitMode(config) {
	const stored = normalizeWarpExitMode(config?.warpExitMode);
	return { value: stored ?? DEFAULT_WARP_EXIT_MODE, chosen: stored !== undefined };
}

/** @returns {string} the selected exit mode; `default` when the configuration
 *  names nothing, an empty string or a value this module does not know. */
export function resolveWarpExitMode(config) {
	return storedWarpExitMode(config).value;
}

/** One entry per action, as data, so a host can render a list without knowing
 *  what running it does. `kind` tells the host which affordance fits: `info`
 *  needs nothing, `action` needs a confirmation, `choice` needs a value first. */
export function menuActions() {
	return [
		{
			id: "status",
			label: "Estado del puente",
			description: "Relay, WARP y egress, ahora mismo",
			kind: "info",
		},
		{
			id: "recycle-warp",
			label: "Reciclar WARP",
			description: "Pedir una dirección nueva cuando algo se traba",
			kind: "action",
			confirm: "¿Reciclar WARP ahora? Las llamadas en curso pueden cortarse.",
		},
		{
			id: "set-warp-mode",
			label: "Modo de WARP",
			description: "off, auto u on; se aplica cuando el relay vuelva a arrancar",
			kind: "choice",
			field: "warpMode",
			choices: WARP_MODES.map((mode) => ({
				value: mode,
				label:
					mode === "off"
						? "off — sin WARP, sale por tu dirección"
						: mode === "auto"
							? "auto — usa WARP cuando la dirección se traba"
							: "on — siempre por WARP",
			})),
		},
		{
			id: "set-warp-exit-mode",
			label: "Reparto de salidas WARP",
			description: "default, fifo o parallel; cuál de las salidas WARP se nombra en cada petición",
			kind: "choice",
			field: "warpExitMode",
			choices: WARP_EXIT_MODES.map((mode) => ({ value: mode, label: WARP_EXIT_MODE_LABELS[mode] })),
			// The value is fully recorded in the configuration, so the menu can render it.
			// `set-warp-mode` cannot: an env override outranks the file, so the file alone
			// would be a lie there and this module does not guess.
			currentValue: storedWarpExitMode,
		},
		{
			id: "diagnose",
			label: "Diagnóstico",
			description: "Todo lo necesario para pegar en un issue",
			kind: "info",
		},
	];
}

/** Sections, so a host with sectors can show them the way Pi does. */
export function menuSections() {
	return [{ id: "bridge", label: "Puente", items: menuActions() }];
}

/** The action with that id, or undefined. A host asking for an id it did not get
 *  from `menuActions()` gets nothing rather than a guess. */
export function menuAction(id) {
	return menuActions().find((action) => action.id === id);
}

/**
 * The state of one choice action: its values, and the one the configuration
 * already holds — `{ id, title, field, value, chosen, choices }`.
 *
 * This is the read that makes a choice renderable: a host shows the list with the
 * current value marked and adds nothing of its own. `value` is never empty —
 * absent, empty and unrecognised all read as `default` — and `chosen` says
 * whether the configuration recorded anything, so "chose default" and "never
 * chose" stay distinguishable.
 *
 * `deps` is the same seam `runMenuAction` takes, so a host and a test reach the
 * configuration the same way and neither parses the file itself. Returns
 * undefined for an action that is not a choice.
 */
export async function menuChoice(id, options = {}) {
	const action = menuAction(id);
	if (action?.kind !== "choice") return undefined;

	const current = typeof action.currentValue === "function" ? await readCurrentValue(action, options.deps) : undefined;
	return {
		id: action.id,
		title: current
			? `${action.label} — modo actual: ${current.value}${current.chosen ? "" : " (sin elegir)"}`
			: action.label,
		field: action.field,
		value: current?.value,
		chosen: current?.chosen,
		choices: action.choices.map((choice) => ({ ...choice, current: choice.value === current?.value })),
	};
}

/** The stored value, through the one accessor. A configuration that cannot be
 *  read selects nothing, which is the behaviour of today — never a failure a host
 *  has to interpret before drawing a dialog. */
async function readCurrentValue(action, deps) {
	const config = deps?.config ?? defaultConfigDeps();
	let stored = {};
	try {
		stored = (await (typeof config.read === "function" ? config.read() : {})) ?? {};
	} catch {
		stored = {};
	}
	return action.currentValue(stored);
}

/**
 * Run one action and return `{ ok, title, lines, value? }`.
 *
 * `deps` exists so a host — and the tests — can substitute the three things that
 * talk to the outside: `status` (relay health), `recycle` (the relay's recycle
 * route) and `config` (`{ read, write }` over the bridge configuration).
 */
export async function runMenuAction(id, options = {}) {
	const action = menuAction(id);
	if (!action) return { ok: false, title: "Acción desconocida", lines: [`No existe «${id}».`] };

	const deps = {
		status: options.deps?.status ?? (async () => relayStatus()),
		recycle: options.deps?.recycle ?? (async () => recycleWarp()),
		config: options.deps?.config ?? defaultConfigDeps(),
	};

	if (id === "status") return describeStatus(await deps.status());
	if (id === "diagnose") return describeDiagnosis(await deps.status(), deps.config);
	if (id === "recycle-warp") return describeRecycle(await deps.recycle());
	if (id === "set-warp-mode") return applyWarpMode(options.value, deps.config);
	if (id === "set-warp-exit-mode") return applyWarpExitMode(options.value, deps.config);

	return { ok: false, title: "Acción sin implementar", lines: [`«${id}» no tiene implementación.`] };
}

function describeStatus(status) {
	const lines = [];
	if (status?.state === "healthy") {
		lines.push(`Relay: contesta en ${relayBaseUrl()}`);
		if (status.warpProxy) lines.push(`WARP: ${status.warpProxy}`);
		if (status.warpMode) lines.push(`Modo de WARP: ${status.warpMode}`);
		if (status.version) lines.push(`Versión: ${status.version}`);
		if (status.gate429?.cause) {
			lines.push(`Aviso: ${status.gate429.detail ?? status.gate429.cause}`);
		}
	} else {
		lines.push(`Relay: no contesta en ${relayBaseUrl()}`);
		lines.push("Sin relay no hay modelos; el próximo host que arranque lo levanta.");
	}
	return { ok: status?.state === "healthy", title: "Estado del puente", lines };
}

function describeRecycle(result) {
	if (result?.state === "recycled") {
		return { ok: true, title: "WARP reciclado", lines: ["El relay pidió una dirección nueva."] };
	}
	if (result?.state === "refused") {
		// The relay's own reason, never a friendlier invention.
		return { ok: false, title: "El relay se negó", lines: [result.reason ?? "sin motivo informado"] };
	}
	return {
		ok: false,
		title: "No se pudo reciclar",
		lines: ["El relay no contestó; nada cambió."],
	};
}

async function applyWarpMode(value, config) {
	const mode = normalizeWarpMode(value);
	if (!mode) {
		return {
			ok: false,
			title: "Modo inválido",
			lines: [`«${value}» no es un modo. Los válidos son ${WARP_MODES.join(", ")}. Nada cambió.`],
		};
	}
	const written = await config.write({ warpEnabled: mode });
	if (!written) {
		return { ok: false, title: "No se pudo guardar", lines: ["La configuración no se pudo escribir."] };
	}
	return {
		ok: true,
		title: `Modo de WARP: ${mode}`,
		lines: ["Guardado. Se aplica cuando el relay vuelva a arrancar."],
	};
}

/** Writes the one key the relay reads, through the one writer. `default` is
 *  stored like any other value: choosing it on purpose is not the same statement
 *  as never choosing, even though both behave the same. */
async function applyWarpExitMode(value, config) {
	const mode = normalizeWarpExitMode(value);
	if (!mode) {
		return {
			ok: false,
			title: "Reparto de salidas inválido",
			lines: [
				`«${value}» no es un modo de salida. Los válidos son ${WARP_EXIT_MODES.join(", ")}. Nada cambió.`,
			],
		};
	}
	const written = await config.write({ warpExitMode: mode });
	if (!written) {
		return { ok: false, title: "No se pudo guardar", lines: ["La configuración no se pudo escribir."] };
	}
	return {
		ok: true,
		title: `Reparto de salidas WARP: ${mode}`,
		// The relay re-reads the configuration on every request, so this one needs no
		// restart — unlike a binary the relay already spawned.
		lines: ["Guardado. Se aplica en la próxima petición, sin reiniciar el relay."],
	};
}

async function describeDiagnosis(status, config) {
	const where = await config.where();
	const lines = [
		`Relay: ${status?.state === "healthy" ? "contesta" : "no contesta"} en ${relayBaseUrl()}`,
		`API key del relay: ${API_KEY === "public" ? "public" : "definida"}`,
		`Configuración: ${where.configPath ?? "sin resolver"}`,
		`Existe: ${where.configExists ? "sí" : "no"}`,
		`Directorio de estado: ${where.stateDir ?? "sin resolver"}`,
		`Puerto del relay: ${RELAY_PORT}`,
	];
	if (status?.state === "healthy") {
		for (const key of ["warpMode", "wireMode", "warpRecycles", "warpTerminal429s"]) {
			if (status[key] !== undefined) lines.push(`${key}: ${status[key]}`);
		}
		if (status.gate429?.cause) lines.push(`gate429: ${status.gate429.cause}`);
	}
	// A diagnosis is read by a human, and often pasted. Secrets never go in.
	return { ok: true, title: "Diagnóstico", lines: lines.map(redact) };
}

/** Nothing in a diagnosis may carry a credential, even if a status field one day
 *  does. Cheap to apply, expensive to get wrong. */
function redact(line) {
	return String(line)
		.replace(/\b(api[-_]?key|token|secret|authorization)\b\s*[:=]\s*\S+/gi, "$1: <redactado>")
		.replace(/Bearer\s+\S+/gi, "Bearer <redactado>");
}

function defaultConfigDeps() {
	return {
		async where() {
			const relay = await import("./relay.mjs");
			const path = relay.BRIDGE_CONFIG_PATH();
			return { configPath: path, configExists: existsSync(path), stateDir: relay.STATE_DIR() };
		},
		async write(patch) {
			const relay = await import("./relay.mjs");
			return relay.writeBridgeConfig(patch);
		},
		async read() {
			const relay = await import("./relay.mjs");
			const path = relay.BRIDGE_CONFIG_PATH();
			if (!existsSync(path)) return {};
			try {
				return JSON.parse(readFileSync(path, "utf-8"));
			} catch {
				return {};
			}
		},
	};
}
