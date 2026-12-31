// The menu the hosts share.
//
// Pi has its own UI (`/free-bridge`, by sectors). opencode has a TUI plugin
// surface and CPAMC has its own interface, so the *model* of what can be done
// lives here once and each host renders it its own way. This module knows which
// actions exist, what they are called, and what each one reports; it does not
// know how a host draws a list.
//
// The install/update rows carry the same confirmation discipline Pi's menu has:
// nothing is downloaded, materialized or replaced until the owner picks the
// action, and every outcome — including "no Bun and no binary to run it" — comes
// back as a result, never an exception. Everything else is read-only or writes
// one key of the shared configuration, and both answer with what the relay said.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { API_KEY, RELAY_PORT, recycleWarp, relayBaseUrl, relayStatus } from "./control.mjs";
import {
	MAX_WARP_TUNING_VALUE,
	WARP_MODES,
	ensureWarp,
	normalizeWarpMaxExits,
	normalizeWarpMode,
	readWarpPoolSize,
	writeWarpPoolSize,
} from "./relay.mjs";

/** The actions any host may offer, in the order they make sense to a human.
 *  The eight Pi rows are all here (`install-relay`, `status`, `set-warp-mode`,
 *  `install-warp`, `recycle-warp`, `set-wire-mode`, `models`, `refresh-session`),
 *  plus the two this model already had that Pi does not: `set-warp-exit-mode`
 *  and `diagnose`. */
export const ACTION_IDS = [
	"install-relay",
	"status",
	"diagnose",
	"set-warp-mode",
	"set-warp-exit-mode",
	"set-warp-max-exits",
	"set-warp-pool-size",
	"set-watchdog",
	"install-warp",
	"recycle-warp",
	"set-wire-mode",
	"models",
	"refresh-session",
];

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

/** The two upstream wire protocols. `v1` is the header set every shipped
 *  install already sends; `v2` adds the session-affinity and client headers. */
export const WIRE_MODES = ["v1", "v2"];

/** @returns {string | undefined} the normalized value, or undefined. */
export function normalizeWireMode(value) {
	const mode = String(value ?? "").trim().toLowerCase();
	return WIRE_MODES.includes(mode) ? mode : undefined;
}

/** What each wire protocol means, in the words Pi's own menu uses. */
const WIRE_MODE_LABELS = {
	v1: "v1 — los cinco headers de siempre (por defecto)",
	v2: "v2 — agrega x-session-affinity, X-Session-Id, x-opencode-client",
};

/** Where the relay serves the web panel, relative to the relay's own origin.
 *  One definition for the route and every menu that links to it. */
export const PANEL_PATH = "/panel";

/** The panel URL a human opens in a browser. Loopback only, like the relay. */
export function panelUrl(port = RELAY_PORT) {
	return `${new URL(relayBaseUrl(port)).origin}${PANEL_PATH}`;
}

/** The opener command for a URL on a platform, pure so it is testable. */
export function panelOpener(url, platform = process.platform) {
	if (platform === "darwin") return { command: "open", args: [url] };
	if (platform === "win32") return { command: "cmd", args: ["/c", "start", "", url] };
	return { command: "xdg-open", args: [url] };
}

/** Best-effort: open the panel in the default browser. Never throws and always
 *  returns the URL, so a headless machine still hands the human a link to
 *  copy. `options.spawn` is injectable for tests, never a live browser. */
export async function openPanel(url = panelUrl(), options = {}) {
	const spawnFn = options.spawn ?? spawn;
	const { command, args } = panelOpener(url, options.platform);
	try {
		const child = spawnFn(command, args, { detached: true, stdio: "ignore" });
		child?.on?.("error", () => {});
		child?.unref?.();
		return {
			ok: true,
			title: "Panel web",
			lines: [url, "Se abre en tu navegador; si no aparece, copiá el enlace en uno."],
		};
	} catch {
		return { ok: false, title: "Panel web", lines: [url, "Abrí el enlace en un navegador."] };
	}
}

/** What the configuration selects, and whether it selected anything at all.
 *  "Never chose" and "chose default" both render `default`, and a reader is
 *  still entitled to tell them apart. */
function storedWarpExitMode(config) {
	const stored = normalizeWarpExitMode(config?.warpExitMode);
	return { value: stored ?? DEFAULT_WARP_EXIT_MODE, chosen: stored !== undefined };
}

/** The `watchdog` block of the bridge config, in its normalized shape. Absent
 *  or malformed means off with the relay's default interval. */
function normalizeWatchdogBlock(value) {
	const off = { enabled: false, intervalSeconds: 60, model: "" };
	if (value === true) return { ...off, enabled: true };
	if (!value || typeof value !== "object" || Array.isArray(value)) return off;
	const raw = Number(value.intervalSeconds);
	return {
		enabled: value.enabled === true,
		intervalSeconds: Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 60,
		model: typeof value.model === "string" ? value.model.trim() : "",
	};
}

function storedWatchdog(config) {
	const wd = normalizeWatchdogBlock(config?.watchdog);
	return {
		value: wd.enabled ? "on" : "off",
		chosen: config?.watchdog !== undefined,
		enabled: wd.enabled,
		intervalSeconds: wd.intervalSeconds,
		model: wd.model,
	};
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
			id: "install-relay",
			label: "Instalar / actualizar relay",
			description: "Deja el relay.mjs de este paquete en el directorio compartido",
			kind: "action",
			confirm:
				"¿Instalar o actualizar el relay ahora? Se reemplaza el relay.mjs compartido; el relay que ya corre sigue con el suyo hasta el próximo arranque.",
		},
		{
			id: "status",
			label: "Estado del puente",
			description: "Relay, WARP y egress, ahora mismo",
			kind: "info",
		},
		{
			id: "diagnose",
			label: "Diagnóstico",
			description: "Todo lo necesario para pegar en un issue",
			kind: "info",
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
			id: "set-warp-max-exits",
			label: "Tope de salidas WARP",
			description: `Cuántas salidas del pool puede usar el relay (entero 1..${MAX_WARP_TUNING_VALUE})`,
			kind: "input",
			field: "warpMaxExits",
			min: 1,
			max: MAX_WARP_TUNING_VALUE,
		},
		{
			id: "set-warp-pool-size",
			label: "Pool del proxy WARP",
			description: `Tamaño del pool del proxy WARP (entero 1..${MAX_WARP_TUNING_VALUE}); se aplica cuando el proxy reinicia o arranca`,
			kind: "input",
			field: "warpPoolSize",
			min: 1,
			max: MAX_WARP_TUNING_VALUE,
		},
		{
			id: "set-watchdog",
			label: "Watchdog de salidas",
			description:
				"Sondea cada tanto cada salida WARP con una petición mínima: si da 429 la parkea y pide otra",
			kind: "choice",
			field: "watchdog",
			choices: [
				{ value: "on", label: "on — sondear las salidas y parkear las que dan 429" },
				{ value: "off", label: "off — sin sondeo" },
			],
			currentValue: storedWatchdog,
		},
		{
			id: "install-warp",
			label: "Instalar / actualizar WARP",
			description: "Descarga y verifica la última versión de warp-minimal",
			kind: "action",
			confirm:
				"¿Instalar o actualizar WARP ahora? Se descarga warp-minimal desde su última release y se verifica su sha256.",
		},
		{
			id: "recycle-warp",
			label: "Reciclar WARP",
			description: "Pedir una dirección nueva cuando algo se traba",
			kind: "action",
			confirm: "¿Reciclar WARP ahora? Las llamadas en curso pueden cortarse.",
		},
		{
			id: "set-wire-mode",
			label: "Protocolo",
			description: "v1 o v2; qué headers viajan al upstream. Se aplica en la próxima petición",
			kind: "choice",
			field: "wireMode",
			choices: WIRE_MODES.map((mode) => ({ value: mode, label: WIRE_MODE_LABELS[mode] })),
			// Same reason as `set-warp-mode`: a RELAY_WIRE_MODE env override outranks
			// the file, so reading only the file would lie about the mode in force.
		},
		{
			id: "models",
			label: "Modelos",
			description: "Los modelos gratis que publica el catálogo del relay",
			kind: "info",
		},
		{
			id: "refresh-session",
			label: "Refrescar sesión",
			description: "Vuelve a leer el catálogo del relay y lo republica en la sesión",
			kind: "action",
		},
	];
}

/** Sections, so a host with sectors can show them the way Pi does: the two
 *  binaries first, the wire protocol on its own, and everything about models is
 *  the session's business. Every action appears in exactly one sector, in the
 *  same order as `ACTION_IDS`. */
export function menuSections() {
	const byId = new Map(menuActions().map((action) => [action.id, action]));
	const items = (ids) => ids.map((id) => byId.get(id)).filter(Boolean);
	return [
		{ id: "relay", label: "Relay", items: items(["install-relay", "status", "diagnose"]) },
		{
			id: "warp",
			label: "WARP",
			items: items([
				"set-warp-mode",
				"set-warp-exit-mode",
				"set-warp-max-exits",
				"set-warp-pool-size",
				"set-watchdog",
				"install-warp",
				"recycle-warp",
			]),
		},
		{ id: "red", label: "Red", items: items(["set-wire-mode"]) },
		{ id: "sesion", label: "Sesión", items: items(["models", "refresh-session"]) },
	];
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

/** The state of one input action: its bounds and the value in force, so a host
 *  opens a prompt with the number the store already holds — `{ id, title, field,
 *  min, max, placeholder, value }`. `value` is undefined when nothing is set.
 *  `deps` is the same seam `runMenuAction` takes. Returns undefined for an
 *  action that is not an input. */
export async function menuInput(id, options = {}) {
	const action = menuAction(id);
	if (action?.kind !== "input") return undefined;
	const deps = options.deps;
	let value;
	try {
		if (action.field === "warpPoolSize") {
			const warpConfig = deps?.warpConfig ?? defaultWarpConfigDeps();
			value = normalizeWarpMaxExits(await (typeof warpConfig.read === "function" ? warpConfig.read() : warpConfig));
		} else {
			const config = deps?.config ?? defaultConfigDeps();
			const stored = typeof config.read === "function" ? await config.read() : {};
			value = normalizeWarpMaxExits(stored?.[action.field]);
		}
	} catch {
		value = undefined;
	}
	return {
		id: action.id,
		title: value ? `${action.label} — actual: ${value}` : `${action.label} — sin configurar`,
		field: action.field,
		min: action.min,
		max: action.max,
		placeholder: `${action.min}..${action.max}`,
		value,
	};
}

/**
 * Run one action and return `{ ok, title, lines, value? }`.
 *
 * `deps` exists so a host — and the tests — can substitute the three things that
 * talk to the outside: `status` (relay health), `recycle` (the relay's recycle
 * route) and `config` (`{ read, write }` over the bridge configuration).
 */
/** A refusal for an action whose injected collaborator was not handed over.
 *  Silence toward the outside and a sentence toward the human: nothing ran. */
function missingDependency(id, name) {
	return {
		ok: false,
		title: "Acción no disponible",
		lines: [`Falta la dependencia «${name}» para «${id}»; nada cambió.`],
	};
}

/**
 * Run one action and return `{ ok, title, lines, value? }`.
 *
 * `deps` exists so a host — and the tests — can substitute the things that talk
 * to the outside: `status` (relay health), `recycle` (the relay's recycle route),
 * `config` (`{ read, write }` over the bridge configuration), `catalog` (the
 * relay's model list), `refresh` (re-reading that list for the session),
 * `materialize` (`core/relay-install.mjs`'s script materialization), `runtime`
 * (whether Bun or a compiled binary can run the relay) and `warpInstall` (the
 * warp-minimal install).
 *
 * A host that passes `deps` is saying which collaborators it has: a missing one
 * is refused with a sentence instead of being replaced by a real one, so a test
 * never touches the network and a host never installs something by accident. A
 * host that passes no `deps` at all is the real one and gets the real ones.
 * Nothing here throws: every failure comes back as an object a toast can show.
 */
export async function runMenuAction(id, options = {}) {
	const action = menuAction(id);
	if (!action) return { ok: false, title: "Acción desconocida", lines: [`No existe «${id}».`] };

	const injected = options.deps !== undefined && options.deps !== null;
	const collaborator = (name, fallback) => {
		if (!injected) return fallback;
		const value = options.deps[name];
		return value === undefined || value === null ? undefined : value;
	};

	const status = collaborator("status", async () => relayStatus());
	const recycle = collaborator("recycle", async () => recycleWarp());
	// A recycle against a dead proxy only reports a refusal; when a host does not
	// inject it, try to bring WARP back first (binary present -> spawn, probe ok
	// -> no-op). A host with an injected deps object only gets this when it hands
	// over `ensureWarp` explicitly, so tests never spawn anything.
	const ensure = collaborator(
		"ensureWarp",
		async () => {
			try {
				return await ensureWarp();
			} catch {
				return false;
			}
		},
	);
	const config = collaborator("config", defaultConfigDeps());
	const warpConfig = collaborator("warpConfig", defaultWarpConfigDeps());
	const catalog = collaborator("catalog", defaultCatalog);
	const refresh = collaborator("refresh", defaultRefresh);
	// No real default: only a host knows where to republish the catalog.
	const publish = collaborator("publish", undefined);
	const materialize = collaborator("materialize", defaultMaterializeRelay);
	const runtime = collaborator("runtime", defaultRelayRuntime);
	const warpInstall = collaborator("warpInstall", defaultWarpInstall);

	try {
		if (id === "status") {
			if (typeof status !== "function") return missingDependency(id, "status");
			return describeStatus(await status());
		}
		if (id === "diagnose") {
			if (typeof status !== "function") return missingDependency(id, "status");
			if (!config || typeof config.where !== "function") return missingDependency(id, "config");
			return await describeDiagnosis(await status(), config);
		}
		if (id === "recycle-warp") {
			if (typeof recycle !== "function") return missingDependency(id, "recycle");
			if (typeof ensure === "function" && !(await ensure())) return describeWarpDown();
			return describeRecycle(await recycle());
		}
		if (id === "set-warp-mode") {
			if (!config || typeof config.write !== "function") return missingDependency(id, "config");
			return await applyWarpMode(options.value, config);
		}
		if (id === "set-warp-exit-mode") {
			if (!config || typeof config.write !== "function") return missingDependency(id, "config");
			return await applyWarpExitMode(options.value, config);
		}
		if (id === "set-warp-max-exits") {
			if (!config || typeof config.write !== "function") return missingDependency(id, "config");
			return await applyWarpMaxExits(options.value, config);
		}
		if (id === "set-warp-pool-size") {
			if (!warpConfig || typeof warpConfig.write !== "function") return missingDependency(id, "warpConfig");
			return await applyWarpPoolSize(options.value, warpConfig);
		}
		if (id === "set-watchdog") {
			if (!config || typeof config.write !== "function") return missingDependency(id, "config");
			return await applyWatchdog(options.value, config);
		}
		if (id === "set-wire-mode") {
			if (!config || typeof config.write !== "function") return missingDependency(id, "config");
			return await applyWireMode(options.value, config);
		}
		if (id === "models") {
			if (typeof catalog !== "function") return missingDependency(id, "catalog");
			return describeModels(await catalog());
		}
		if (id === "refresh-session") {
			if (typeof refresh !== "function") return missingDependency(id, "refresh");
			// Re-reading the catalog is not refreshing the session: without a
			// publisher that puts it back into the host session, say so instead of
			// reporting success for work nobody did.
			if (typeof publish !== "function") return missingDependency(id, "publish");
			const list = await refresh();
			const published = await publish(list);
			return describeRefresh(list, published);
		}
		if (id === "install-relay") {
			if (typeof materialize !== "function") return missingDependency(id, "materialize");
			if (typeof runtime !== "function") return missingDependency(id, "runtime");
			return await installRelay(materialize, runtime);
		}
		if (id === "install-warp") {
			if (typeof warpInstall !== "function") return missingDependency(id, "warpInstall");
			return await installWarp(warpInstall);
		}
	} catch (err) {
		// A collaborator that threw is reported, never propagated: a host must
		// still be able to draw its toast.
		return { ok: false, title: "La acción falló", lines: [err?.message ?? String(err)] };
	}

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

/** The proxy is not answering and could not be started (no binary or a failed
 *  spawn): say so before asking the relay to rotate nothing. */
function describeWarpDown() {
	return {
		ok: false,
		title: "El proxy WARP no responde",
		lines: [
			"No hay proxy WARP contestando en el puerto local y no se pudo arrancar.",
			"Instalá o actualizá WARP y volvé a intentar; nada cambió.",
		],
	};
}

function describeRecycle(result) {
	// control.recycleWarp answers {status} (recycled|refused|unreachable) while
	// test doubles and older callers may send {state}; accept both so a real
	// recycle is never reported as a failure.
	const outcome = result?.state ?? result?.status;
	if (outcome === "recycled") {
		return { ok: true, title: "WARP reciclado", lines: ["El relay pidió una dirección nueva."] };
	}
	if (outcome === "refused") {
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

/** Writes `warpMaxExits` through the one bridge-config writer. The relay
 *  re-reads the bridge configuration on every request, so this applies on the
 *  next request without a restart — the same store the panel writes. */
async function applyWarpMaxExits(value, config) {
	const chosen = normalizeWarpMaxExits(value);
	if (!chosen || chosen > MAX_WARP_TUNING_VALUE) {
		return {
			ok: false,
			title: "Límite de salidas inválido",
			lines: [`Tiene que ser un entero entre 1 y ${MAX_WARP_TUNING_VALUE}. Nada cambió.`],
		};
	}
	const written = await config.write({ warpMaxExits: chosen });
	if (!written) {
		return { ok: false, title: "No se pudo guardar", lines: ["La configuración no se pudo escribir."] };
	}
	return {
		ok: true,
		title: `Tope de salidas WARP: ${chosen}`,
		lines: ["Guardado. El relay lo toma en la próxima petición, sin reiniciar."],
	};
}

/** Writes the watchdog's `enabled` switch, keeping the model and interval the
 *  configuration already holds. Same store and same writer the panel uses. */
async function applyWatchdog(value, config) {
	const choice = String(value ?? "").trim().toLowerCase();
	if (choice !== "on" && choice !== "off") {
		return {
			ok: false,
			title: "Watchdog inválido",
			lines: [`«${value}» no es on ni off. Nada cambió.`],
		};
	}
	let stored = {};
	try {
		stored = (await (typeof config.read === "function" ? config.read() : {})) ?? {};
	} catch {
		stored = {};
	}
	const current = normalizeWatchdogBlock(stored.watchdog);
	const next = { ...current, enabled: choice === "on" };
	const written = await config.write({ watchdog: next });
	if (!written) {
		return { ok: false, title: "No se pudo guardar", lines: ["La configuración no se pudo escribir."] };
	}
	return {
		ok: true,
		title: `Watchdog: ${choice}`,
		lines: [
			choice === "on"
				? `Sondea cada ${next.intervalSeconds} s con ${next.model ? `el modelo ${next.model}` : "el primer modelo gratis del catálogo"}.`
				: "El relay ya no sondea las salidas.",
			"Se aplica en la próxima petición, sin reiniciar el relay.",
		],
	};
}

/** Writes `pool_size` into warp-minimal's config, through the same writer the
 *  panel uses, so the bound and the message are the relay's own. */
async function applyWarpPoolSize(value, warpConfig) {
	const chosen = normalizeWarpMaxExits(value);
	if (!chosen || chosen > MAX_WARP_TUNING_VALUE) {
		return {
			ok: false,
			title: "Tamaño de pool inválido",
			lines: [`Tiene que ser un entero entre 1 y ${MAX_WARP_TUNING_VALUE}. Nada cambió.`],
		};
	}
	const result = await warpConfig.write(chosen);
	if (result && typeof result === "object" && typeof result.ok === "boolean") return result;
	if (result === true) {
		return {
			ok: true,
			title: `Pool del proxy WARP en ${chosen}`,
			lines: ["Se aplica cuando el proxy WARP reinicie (o arranque)."],
		};
	}
	return { ok: false, title: "No se pudo guardar", lines: ["La configuración del proxy WARP no se pudo escribir."] };
}

/** Writes the one key the relay reads, through the one writer. The relay
 *  re-reads the wire mode on every request, so this needs no restart. */
async function applyWireMode(value, config) {
	const mode = normalizeWireMode(value);
	if (!mode) {
		return {
			ok: false,
			title: "Protocolo inválido",
			lines: [`«${value}» no es un protocolo. Los válidos son ${WIRE_MODES.join(", ")}. Nada cambió.`],
		};
	}
	const written = await config.write({ wireMode: mode });
	if (!written) {
		return { ok: false, title: "No se pudo guardar", lines: ["La configuración no se pudo escribir."] };
	}
	return {
		ok: true,
		title: `Protocolo: ${mode}`,
		lines: ["Guardado. Se aplica en la próxima petición, sin reiniciar el relay."],
	};
}

/** The catalog the relay publishes, listed one model per line. An unavailable
 *  catalog repeats what the relay (or the route) said, verbatim. */
function describeModels(catalog) {
	if (!catalog || typeof catalog !== "object") {
		return { ok: false, title: "Catálogo no disponible", lines: ["El relay no devolvió un catálogo."] };
	}
	if (catalog.unavailable) {
		return { ok: false, title: "Catálogo no disponible", lines: [String(catalog.unavailable)] };
	}
	const models = Array.isArray(catalog.models) ? catalog.models : [];
	if (models.length === 0) {
		return {
			ok: true,
			title: "Modelos",
			lines: [`El relay respondió sin modelos gratis (${catalog.source ?? "sin origen"}).`],
		};
	}
	return {
		ok: true,
		title: `Modelos (${models.length})`,
		lines: models.map((model) => String(model?.id ?? model)),
	};
}

/** Re-reads the catalog for the session. A failure keeps the list that is in
 *  force and says so; it never claims a refresh that did not happen. */
function describeRefresh(catalog, published) {
	if (!catalog || typeof catalog !== "object") {
		return {
			ok: false,
			title: "No se pudo refrescar",
			lines: ["El relay no devolvió un catálogo; se mantiene la lista actual."],
		};
	}
	if (catalog.unavailable) {
		return {
			ok: false,
			title: "No se pudo refrescar",
			lines: [`Catálogo no disponible: ${catalog.unavailable}. Se mantiene la lista actual.`],
		};
	}
	const models = Array.isArray(catalog.models) ? catalog.models : [];
	if (models.length === 0) {
		return {
			ok: false,
			title: "No se pudo refrescar",
			lines: [
				`El servicio respondió sin modelos gratis (${catalog.source ?? "sin origen"}). Se mantiene la lista actual.`,
			],
		};
	}
	const lines = [models.map((model) => String(model?.id ?? model)).join(", ")];
	// Reading the catalog is only half of it: the list has to reach the session.
	if (published === undefined || published === null || published === false) {
		return {
			ok: false,
			title: "No se pudo refrescar",
			lines: [...lines, "El catálogo se leyó, pero no se pudo republicar en la sesión; se mantiene la lista actual."],
		};
	}
	return {
		ok: true,
		title: `Sesión refrescada: ${models.length} modelos`,
		lines,
	};
}

/** Materializes the packaged relay.mjs and reports what the installer said.
 *  A machine with neither Bun nor a compiled binary gets the honest sentence:
 *  the script is in place, but there is nothing to run it with yet. */
async function installRelay(materialize, runtime) {
	const outcome = await materialize();
	if (!outcome || typeof outcome !== "object") {
		return { ok: false, title: "No se pudo instalar el relay", lines: ["La instalación no devolvió resultado; nada cambió."] };
	}
	const path = outcome.path ?? "el directorio compartido";
	if (outcome.status === "failed") {
		return {
			ok: false,
			title: "No se pudo instalar el relay",
			lines: [String(outcome.reason ?? "la instalación no informó un motivo")],
		};
	}
	const lines = [
		outcome.status === "copied"
			? `Relay instalado en ${path}.`
			: outcome.status === "replaced"
				? `Relay actualizado en ${path}.`
				: outcome.status === "unchanged"
					? `El relay de ${path} ya estaba al día; nada cambió.`
					: `El relay quedó en ${path}.`,
	];

	const where = await runtime();
	const bunReady = Boolean(where?.bunReady);
	const binaryPresent = Boolean(where?.binaryPresent);
	if (!bunReady && !binaryPresent) {
		lines.push("No hay Bun ni un binario del relay: el script está, pero no hay con qué ejecutarlo.");
		return { ok: false, title: "Relay instalado, pero no se puede ejecutar", lines };
	}
	lines.push(bunReady ? "Se ejecuta con Bun." : "Se ejecuta con el binario publicado.");
	return {
		ok: true,
		title: outcome.status === "replaced" ? "Relay actualizado" : "Relay instalado",
		lines,
	};
}

/** Installs or updates warp-minimal through the injected installer and repeats
 *  its own words on failure. */
async function installWarp(warpInstall) {
	const result = await warpInstall();
	if (!result || typeof result !== "object") {
		return { ok: false, title: "No se pudo instalar WARP", lines: ["La instalación no devolvió resultado; nada cambió."] };
	}
	if (result.status === "installed" || result.status === "updated") {
		return {
			ok: true,
			title: "WARP instalado",
			lines: [
				result.path ? `warp-minimal quedó en ${result.path}.` : "warp-minimal quedó instalado.",
				...(result.tag ? [`Versión: ${result.tag}.`] : []),
			],
		};
	}
	if (result.status === "unchanged" || result.status === "up-to-date" || result.status === "same-build") {
		return {
			ok: true,
			title: "WARP al día",
			lines: [String(result.reason ?? "El binario instalado ya es el publicado; nada cambió.")],
		};
	}
	return {
		ok: false,
		title: "No se pudo instalar WARP",
		lines: [String(result.reason ?? "la instalación no informó un motivo")],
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

/** Read and write the proxy's pool size in warp-minimal's own config through
 *  the core helpers, never a second copy of the rule. */
function defaultWarpConfigDeps() {
	return {
		read() {
			return readWarpPoolSize();
		},
		write(size) {
			return writeWarpPoolSize(size);
		},
	};
}

/** The real catalog read, imported lazily so `core/panel.mjs` (which imports this
 *  module from inside the relay) does not drag a network call into its load. */
async function defaultCatalog() {
	const relay = await import("./relay.mjs");
	return relay.fetchRelayCatalog(AbortSignal.timeout(8000));
}

/** Refreshing the session re-reads the same catalog: one door to the relay. */
async function defaultRefresh() {
	return defaultCatalog();
}

/** The packaged relay.mjs into the shared home, through the one installer. */
async function defaultMaterializeRelay() {
	const install = await import("./relay-install.mjs");
	return install.materializeRelayScript();
}

/** Is there something that can run the relay: Bun or a compiled binary? Same
 *  order the relay spawn applies, so the menu reports what start would see. */
async function defaultRelayRuntime() {
	const relay = await import("./relay.mjs");
	const configured = relay.readBridgeConfig().relayBin?.trim();
	const relayDir = relay.resolveRelayInstallDir();
	// A configured relayBin may be a versioned compiled binary (the normal shape
	// after an install): it counts as present when the file is there.
	const binaryPresent =
		(Boolean(configured) && existsSync(configured)) ||
		Object.values(relay.RELAY_ASSETS).some((name) => existsSync(join(relayDir, name)));
	return { bunReady: relay.resolveBunPath() !== undefined, binaryPresent };
}

/** Download, verify and place warp-minimal, using the core's own installer. */
async function defaultWarpInstall() {
	const warp = await import("./warp.mjs");
	const asset = await warp.findWarpAsset();
	if (!asset) {
		return { status: "failed", reason: "no se pudo leer la última release de warp-minimal; nada cambió" };
	}
	const installed = await warp.installWarpBinary(asset, undefined);
	if (!installed) {
		return { status: "failed", reason: `la descarga o la verificación de ${asset.tag} falló; nada cambió` };
	}
	return { status: "installed", path: installed, tag: asset.tag };
}
