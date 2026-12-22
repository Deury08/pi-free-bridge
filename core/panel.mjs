/**
 * The console: one screen for the relay and the WARP.
 *
 * The bridge had no interface of its own — the state lived in `/health`, in Pi's
 * menu and in the terminal — so this is where a human looks to see what is
 * happening and to change the one setting that matters. It is served by the
 * relay itself, which means no new service, no build step and no dependency: the
 * panel is a string this module returns.
 *
 * The layout follows `design/bridge-web/02-consola-operador.html`: a sticky
 * instrument bar, then egress, mode and activity side by side, because the whole
 * point is watching without scrolling. Everything the page shows is measured;
 * a refusal keeps the relay's own words.
 *
 * It never installs, updates or deletes anything, and it never exposes a port:
 * the page is reachable only wherever the relay already answers, which is
 * loopback.
 */

// The exit-selection values live in the shared menu model, so the panel and the
// other hosts read the same three strings instead of each keeping a copy. The
// `warpExitMode` value is *which* WARP exit is named in each attempt; `mode`
// above is *whether* WARP is used at all. Two keys, never confused.
import { WARP_EXIT_MODES, normalizeWarpExitMode } from "./menu.mjs";

/** Largest count the panel accepts for the exit cap or the proxy pool (S2). */
export const MAX_WARP_TUNING_VALUE = 64;
import { compareRelayVersion } from "./relay-install.mjs";
import { readPointer } from "./state.mjs";

/** Where the panel answers, relative to the relay's own origin. */
export const PANEL_PATH = "/panel";

/** The three modes the relay understands; anything else is refused. */
export const PANEL_MODES = ["off", "auto", "on"];

/** The page's stylesheet, kept next to its markup so the pair can be read as one
 *  thing. Tokens are the artboard's: a dark console, monospace for numbers. */
const STYLE = `
:root{--bg:#07090c;--panel:#0d1117;--line:#1b232e;--line2:#111823;--text:#dbe4ee;--muted:#7d8b9a;--dim:#4d5a68;--ok:#22c55e;--warn:#eab308;--bad:#f87171;--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:13px/1.55 var(--mono)}
:focus-visible{outline:2px solid var(--ok);outline-offset:2px}
.bar{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;background:#05070a;border-bottom:1px solid var(--line)}
.bar>div{padding:9px 15px;border-right:1px solid var(--line2);display:flex;flex-direction:column;justify-content:center;gap:1px}
.bar .k{color:var(--dim);font-size:10px;letter-spacing:.9px;text-transform:uppercase}
.bar .v{font-size:13.5px;font-weight:600}
.bar .v.ok{color:var(--ok)}.bar .v.warn{color:var(--warn)}.bar .v.bad{color:var(--bad)}
.bar .grow{margin-left:auto;border-right:0;align-items:flex-end}
.bar .clock{color:var(--dim);font-size:11px}
main{display:grid;gap:1px;background:var(--line2);padding:1px}
.cols{display:grid;grid-template-columns:1fr 1fr 1fr;gap:1px;background:var(--line2)}
section.panel{background:var(--panel);min-width:0}
section.panel>h2{margin:0;padding:8px 12px;font-size:10.5px;font-weight:500;letter-spacing:1.1px;text-transform:uppercase;color:var(--muted);border-bottom:1px solid var(--line2);display:flex;justify-content:space-between;gap:10px;align-items:center}
section.panel>h2 span{color:var(--dim);letter-spacing:0;text-transform:none}
.pad{padding:12px;display:grid;gap:10px}
.kv{display:grid;grid-template-columns:1fr auto;gap:3px 12px;font-size:12.5px;margin:0}
.kv dt{color:var(--muted)}.kv dd{margin:0;text-align:right}
.kv dd.ok{color:var(--ok)}.kv dd.warn{color:var(--warn)}.kv dd.bad{color:var(--bad)}
.gauge{display:grid;gap:4px}
.gauge .label{display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted)}
.gauge .track{height:6px;background:#131b26;border-radius:2px;overflow:hidden}
.gauge .fill{height:100%;background:var(--ok);transition:width .6s ease}.gauge .fill.warn{background:var(--warn)}.gauge .fill.bad{background:var(--bad)}
.note{border-left:2px solid var(--warn);background:#12100a;padding:9px 11px;color:#e3cd7f;font-size:12px;line-height:1.55}
.note b{color:#f6e2a0}.note code{color:#d8c07a}
.note.calm{border-left-color:var(--ok);background:#0a1410;color:#9fd8b5}
button{font:12px var(--mono);cursor:pointer;background:#131b26;color:var(--text);border:1px solid var(--line);border-radius:4px;padding:6px 11px}
button:hover{background:#1a2431}
button.bad{border-color:#4a1a1a;color:#fca5a5;background:#150d0d}
button[aria-pressed=true]{background:#0d2a1a;border-color:#1c6b3f;color:#86efac}
.row{display:flex;flex-wrap:wrap;gap:7px;align-items:center}
.hint{color:var(--dim);font-size:11px;margin:0}
.modes{display:grid;grid-template-columns:repeat(3,1fr);gap:1px;background:var(--line2);border:1px solid var(--line2)}
.modes button{border:0;border-radius:0;background:var(--panel);display:grid;gap:3px;text-align:left;padding:9px 11px}
.modes button[aria-pressed=true]{background:#0b2417;box-shadow:inset 0 -2px 0 var(--ok)}
.modes .m{font-weight:600}
.modes .d{color:var(--dim);font-size:10.5px;line-height:1.4}
pre.log{margin:0;padding:10px 12px;background:#05070a;border-top:1px solid var(--line2);font:11.5px/1.75 var(--mono);color:#8b9cad;max-height:178px;overflow:auto;white-space:pre-wrap}
pre.log .t{color:var(--dim)}pre.log .ok{color:var(--ok)}pre.log .w{color:var(--warn)}pre.log .b{color:var(--bad)}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{padding:6px 12px;text-align:left;border-bottom:1px solid var(--line2)}
th{color:var(--dim);font-weight:400;font-size:10px;letter-spacing:.9px;text-transform:uppercase}
td.r{text-align:right}tr:last-child td{border-bottom:0}
.t{font-size:10.5px;padding:1px 6px;border:1px solid var(--line);border-radius:3px;color:var(--muted)}
.t.ok{color:#86efac;border-color:#1c6b3f}.t.w{color:#f3d67a;border-color:#4a3a08}.t.b{color:#fca5a5;border-color:#4a1a1a}
.sub{border-top:1px solid var(--line2);padding-top:9px;display:grid;gap:6px}
.sub h3{margin:0;font-size:10px;letter-spacing:.9px;text-transform:uppercase;color:var(--dim);font-weight:500}
input[type=number]{font:12.5px var(--mono);background:#0b1119;color:var(--text);border:1px solid var(--line);border-radius:4px;padding:6px 8px;width:9ch}
input[type=number]::placeholder{color:var(--dim)}
.row label{flex:1 1 100%;color:var(--muted);font-size:11.5px}
.live{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--ok);margin-right:6px;vertical-align:middle}
@keyframes beat{0%{box-shadow:0 0 0 0 rgba(34,197,94,.65)}100%{box-shadow:0 0 0 9px rgba(34,197,94,0)}}
.live.beat{animation:beat .9s ease-out}
@keyframes flash{0%{filter:brightness(2.2)}100%{filter:none}}
.v.tick{animation:flash .7s ease-out}
.status{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
@media(max-width:1180px){.cols{grid-template-columns:1fr 1fr}}
@media(max-width:760px){.cols{grid-template-columns:1fr}.bar>div{flex:1 1 45%}}
@media(prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
`;

/** Escape for text and attributes. Every value on this page comes from the relay
 *  or from a config file a human edits, so none of it is trusted markup. */
export function escapeHtml(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** Human wording for the parked window, so a reader does not divide milliseconds. */
export function humanWindow(ms) {
	const seconds = Math.max(0, Math.round(Number(ms ?? 0) / 1000));
	if (seconds === 0) return "libre";
	if (seconds < 60) return `${seconds} s`;
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.round((seconds % 3600) / 60);
	if (hours > 0) return `${hours} h ${minutes} min`;
	return `${minutes} min`;
}

function kv(rows) {
	return `<dl class="kv">${rows
		.map(([term, value, tone]) => `<dt>${escapeHtml(term)}</dt><dd${tone ? ` class="${tone}"` : ""}>${escapeHtml(value)}</dd>`)
		.join("")}</dl>`;
}

/** The whole page. `state` is what the relay knows right now; nothing is invented
 *  and a missing value is shown as missing, never as zero. */
/** The version the pointer names, read from the file name. Reading only: the
 *  version check never executes the script it measures (S8). */
export function availableRelayVersion(pointer) {
	const script = pointer?.relayScript;
	if (typeof script !== "string" || !script) return undefined;
	const named = /relay-([^/\\]+\.mjs)$/.exec(script);
	return named ? named[1].replace(/\.mjs$/, "") : undefined;
}

/** S7: a newer copy waits for a restart; nothing kills the relay that answers.
 *  An unreadable pointer says nothing rather than inventing a warning. */
export function relayUpdateNotice(runningVersion) {
	const read = readPointer();
	if (read.status !== "ok") return undefined;
	const available = availableRelayVersion(read.pointer);
	if (!available) return undefined;
	const cmp = compareRelayVersion(available, runningVersion);
	if (cmp === null || cmp <= 0) return undefined;
	return `relay v${available} disponible, se aplica al reiniciar`;
}

export function renderPanel(state = {}) {
	const relay = state.relay ?? {};
	const warp = state.warp ?? {};
	const models = Array.isArray(state.models) ? state.models : [];
	const activity = Array.isArray(state.activity) ? state.activity : [];
	const parked = Number(relay.localParkedForMs ?? 0);
	const mode = PANEL_MODES.includes(warp.mode) ? warp.mode : "off";
	const exits = Number(warp.exitsUsable ?? 0);
	const gate = relay.gate429 ?? null;
	// Which exit serves each request. Read from the state the relay measures and
	// nothing else: when the relay does not publish it there is no current value,
	// and a default is never shown as if the configuration had chosen it.
	const exitModePublished = typeof warp.warpExitMode === "string" && warp.warpExitMode.trim() !== "";
	const exitMode = normalizeWarpExitMode(warp.warpExitMode);
	// S3/S4 (panel-vivo): the pool as the relay judges it, the ledger's live
	// parks and the current egress. A relay that does not publish them says
	// "sin datos"; it is never rendered as zero.
	const settings = state.settings && typeof state.settings === "object" ? state.settings : null;
	const maxExits = settings && Number.isInteger(settings.warpMaxExits) && settings.warpMaxExits >= 1 ? settings.warpMaxExits : null;
	const poolSize = settings && Number.isInteger(settings.warpPoolSize) && settings.warpPoolSize >= 1 ? settings.warpPoolSize : null;
	const poolSource = settings && typeof settings.warpPoolSizeSource === "string" ? settings.warpPoolSizeSource : null;
	const exitRows = Array.isArray(state.exits) ? state.exits : null;
	const parkedRows = Array.isArray(state.parked) ? state.parked : null;
	const egress = state.egress && typeof state.egress === "object" ? state.egress : null;
	const egressNow = egress && egress.now && typeof egress.now === "object" ? egress.now : null;
	const egressNowBlock = egressNow
		? `<div id="egress-now-body">${kv(
				egressNow.kind === "warp"
					? [
							["salida actual", egressNow.exitId ?? "—"],
							["IP", egressNow.ip ?? "—"],
							["estado", egressNow.parked ? `parkeada ${humanWindow(egressNow.parkedForMs)}` : "disponible", egressNow.parked ? "warn" : "ok"],
						]
					: [
							["egress actual", "local (IP de la máquina)"],
							["estado", egressNow.parked ? `parkeada ${humanWindow(egressNow.parkedForMs)}` : "disponible", egressNow.parked ? "warn" : "ok"],
						],
			)}</div>`
		: `<div id="egress-now-body"><p class="hint">sin datos</p></div>`;
	const exitsBlock =
		exitRows === null
			? `<div id="exits-body"><p class="hint">sin datos</p></div>`
			: exitRows.length === 0
				? `<div id="exits-body"><p class="hint">sin datos</p></div>`
				: `<div id="exits-body"><table>
			<thead><tr><th scope="col">salida</th><th scope="col">estado</th><th scope="col">ip</th><th scope="col">usable</th><th scope="col">parqueada</th></tr></thead>
			<tbody>${exitRows
				.map((entry) => {
					const parks = Array.isArray(entry?.parkedByModel) ? entry.parkedByModel : [];
					const parkedText = Number(entry?.parkedForMs ?? 0) > 0 ? `sí · ${humanWindow(entry.parkedForMs)}` : "no";
					const modelText = parks.length > 0 ? ` (${parks.map((m) => `${m.model} ${humanWindow(m.remainingMs)}`).join(" · ")})` : "";
					return `<tr><td>${escapeHtml(entry?.id ?? "—")}</td><td>${escapeHtml(entry?.state ?? "—")}</td><td>${escapeHtml(entry?.ip ?? "—")}</td><td>${entry?.usable ? "sí" : "no"}</td><td>${escapeHtml(parkedText + modelText)}</td></tr>`;
				})
				.join("")}</tbody></table></div>`;
	const parkedBlock =
		parkedRows === null
			? `<div id="parked-body"><p class="hint">sin datos</p></div>`
			: parkedRows.length === 0
				? `<div id="parked-body"><p class="hint">nada parqueado</p></div>`
				: `<div id="parked-body"><table>
			<thead><tr><th scope="col">egress</th><th scope="col">motivo</th><th scope="col">hits</th><th scope="col">ventana</th><th scope="col">por modelo</th></tr></thead>
			<tbody>${parkedRows
				.map((entry) => {
					const models = Array.isArray(entry?.models) ? entry.models : [];
					const modelText = models.length > 0 ? models.map((m) => `${m.model} (${humanWindow(m.remainingMs)})`).join(" · ") : "—";
					return `<tr><td>${escapeHtml(entry?.egress ?? "—")}</td><td>${escapeHtml(entry?.reason ?? "—")}</td><td class="r">${escapeHtml(entry?.hits ?? "—")}</td><td class="r">${escapeHtml(humanWindow(entry?.remainingMs))}</td><td>${escapeHtml(modelText)}</td></tr>`;
				})
				.join("")}</tbody></table></div>`;

	const instrument = (label, value, tone, id) =>
		`<div><span class="k">${escapeHtml(label)}</span><span class="v${tone ? ` ${tone}` : ""}"${id ? ` id="${id}"` : ""}>${escapeHtml(value)}</span></div>`;

	const gateNote = gate
		? `<div class="note"><b>El egress local se quedó sin cuota.</b>
			El relay lo tiene parkeado ${escapeHtml(humanWindow(parked))} y prefiere WARP. Sin exits frescos,
			los modelos gratis devuelven 429 aunque el cableado esté bien.
			<span class="hint">gate429 · ${escapeHtml(gate.cause ?? "desconocido")}</span></div>`
		: `<div class="note calm"><b>El egress local puede usarse.</b> No hay castigo activo.</div>`;

	const modeButton = (value, detail) =>
		`<button type="button" data-mode="${escapeHtml(value)}" aria-pressed="${value === mode}">
			<span class="m">${escapeHtml(value)}</span><span class="d">${escapeHtml(detail)}</span></button>`;

	const exitModeButton = (value, detail) =>
		`<button type="button" data-exit-mode="${escapeHtml(value)}" aria-pressed="${value === exitMode}">
			<span class="m">${escapeHtml(value)}</span><span class="d">${escapeHtml(detail)}</span></button>`;

	// What the reader is told about the current value. Three honest states: the
	// relay named a value this panel knows, it named one it does not, or it did not
	// name anything at all (an older relay, or one that does not publish it yet).
	const exitModeLine = exitMode
		? `<p class="hint" id="exit-current">Reparto actual: <b>${escapeHtml(exitMode)}</b></p>`
		: exitModePublished
			? `<p class="hint" id="exit-current">El relay publica «${escapeHtml(warp.warpExitMode)}», que este panel no reconoce; los válidos son ${escapeHtml(WARP_EXIT_MODES.join(", "))}.</p>`
			: `<p class="hint" id="exit-current">El relay no está publicando el reparto de salidas: este panel no muestra un valor inventado.</p>`;

	const modelRows =
		models.length === 0
			? `<tr><td colspan="4" class="hint">El catálogo todavía no respondió.</td></tr>`
			: models
					.map(
						(model) => `<tr>
					<td>${escapeHtml(model.id)}</td>
					<td>${escapeHtml(model.hosts ?? "—")}</td>
					<td><span class="t ${escapeHtml(model.tone ?? "")}">${escapeHtml(model.status ?? "sin datos")}</span></td>
					<td class="r">${escapeHtml(model.latency ?? "—")}</td>
				</tr>`,
					)
					.join("");

	return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Puente · Consola</title>
<style>${STYLE}</style>
</head>
<body data-panel>
<p class="status" role="status" aria-live="polite" id="announcer"></p>

<div class="bar" role="group" aria-label="Estado al instante">
	${instrument("relay", `${relay.port ?? "—"} ${relay.ok ? "up" : "caído"}`, relay.ok ? "ok" : "bad", "i-relay")}
	${instrument("warp", `${warp.port ?? "—"} · ${exits} ${exits === 1 ? "exit" : "exits"}`, exits > 0 ? "ok" : "bad", "i-warp")}
	${instrument("modo", mode, "", "i-mode")}
	${instrument("egress local", gate ? `parkeado ${humanWindow(parked)}` : "libre", gate ? "warn" : "ok", "i-egress")}
	${instrument("modelos", String(models.length || "—"), "", "i-models")}
	${instrument("429", `${Number(warp.terminal429s ?? 0)} terminal${Number(warp.terminal429s ?? 0) === 1 ? "" : "es"}`, Number(warp.terminal429s ?? 0) > 0 ? "bad" : "ok", "i-429")}
	<div class="grow"><span class="k">actualizado</span><span class="clock"><span class="live" id="live" aria-hidden="true"></span><span id="clock">ahora</span></span></div>
</div>

<main>
	<div class="cols">
		<section class="panel" aria-labelledby="egress-title">
			<h2 id="egress-title">Egress <span>de dónde sale cada llamada</span></h2>
			<div class="pad">
				${gateNote}
				<div class="gauge">
					<div class="label"><span>cuota local</span><span class="${gate ? "bad" : ""}" style="${gate ? "color:var(--bad)" : "color:var(--ok)"}">${gate ? "parkeada" : "disponible"}</span></div>
					<div class="track"><div class="fill ${gate ? "bad" : "ok"}" style="width:${gate ? "2%" : "100%"}"></div></div>
				</div>
				<div class="gauge">
					<div class="label"><span>exits WARP usables</span><span>${exits}</span></div>
					<div class="track"><div class="fill ${exits > 0 ? "ok" : "bad"}" style="width:${exits > 0 ? "100%" : "2%"}"></div></div>
				</div>
				${kv([
					["modo efectivo", mode],
					["origen", warp.modeSource ?? "—"],
					["reciclados", String(warp.recycles ?? 0)],
					["cross-exit", `${Number(warp.crossExitAttempts ?? 0)} intentos`],
					["ventana", humanWindow(parked), gate ? "warn" : "ok"],
				])}
				<div class="row">
					<button class="bad" type="button" id="recycle">Reciclar WARP</button>
				</div>
				<p class="hint">Reciclar rota los exits y puede cortar llamadas en curso. Pide confirmación.</p>
				<div class="sub">
					<h3>Egress actual</h3>
					${egressNowBlock}
				</div>
				<div class="sub">
					<h3>Salidas</h3>
					${exitsBlock}
				</div>
				<div class="sub">
					<h3>Parqueadas</h3>
					${parkedBlock}
				</div>
			</div>
		</section>

		<section class="panel" aria-labelledby="mode-title">
			<h2 id="mode-title">Modo <span>se aplica al relay sin reiniciarlo</span></h2>
			<div class="pad">
				<div class="modes" role="group" aria-label="Modo de WARP">
					${modeButton("off", "nunca sale por WARP")}
					${modeButton("auto", "tu IP primero, WARP al agotarse")}
					${modeButton("on", "todo por WARP, 502 si falla")}
				</div>
				<div class="row">
					<button type="button" id="apply">Aplicar modo</button>
				</div>
				<p class="hint" id="mode-hint">Elegir un modo no lo aplica: revisá y confirmá con Aplicar.</p>
				<div class="modes" role="group" aria-label="Reparto de salidas WARP">
					${exitModeButton("default", "como hoy: siempre la primera salida sana")}
					${exitModeButton("fifo", "agota la primera salida antes de pasar a la siguiente")}
					${exitModeButton("parallel", "alterna: dos peticiones seguidas no salen por la misma")}
				</div>
				${exitModeLine}
				<div class="row">
					<button type="button" id="apply-exit">Aplicar reparto</button>
				</div>
				<p class="hint" id="exit-hint">Elegir un reparto no lo aplica: revisá y confirmá con Aplicar reparto.</p>
				<p class="hint" id="exit-distribution">La distribución por salida no se muestra: el relay todavía no publica el contador por salida.</p>
				<div class="sub">
					<h3>Salidas WARP</h3>
					<div class="row">
						<label for="max-exits">Cuántas salidas usa el relay (1–64)</label>
						<input id="max-exits" type="number" min="1" max="64" step="1" inputmode="numeric" value="${maxExits === null ? "" : escapeHtml(String(maxExits))}" placeholder="sin límite" aria-describedby="max-exits-hint">
						<button type="button" id="apply-max-exits">Aplicar</button>
					</div>
					<p class="hint" id="max-exits-hint">${
						maxExits !== null
							? `El relay usa hasta ${escapeHtml(String(maxExits))} ${maxExits === 1 ? "salida" : "salidas"} del pool WARP.`
							: settings
								? "El relay usa todas las salidas del pool (sin límite)."
								: "sin datos"
					}</p>
					<div class="row">
						<label for="pool-size">Tamaño del pool del proxy WARP (1–64)</label>
						<input id="pool-size" type="number" min="1" max="64" step="1" inputmode="numeric" value="${poolSize === null ? "" : escapeHtml(String(poolSize))}" placeholder="—" aria-describedby="pool-size-hint">
						<button type="button" id="apply-pool-size">Aplicar</button>
					</div>
					<p class="hint" id="pool-size-hint">${
						poolSize !== null
							? `El proxy WARP trabaja con ${escapeHtml(String(poolSize))} ${poolSize === 1 ? "salida" : "salidas"}${poolSource === "proxy" ? " (publicado por el proxy)" : " (configurado)"}. Escribir un número lo guarda en la config del proxy; se aplica cuando el proxy reinicie.`
							: "El proxy no publicó su tamaño de pool. Escribí un número para fijarlo; se aplica cuando el proxy reinicie."
					}</p>
				</div>
			</div>
		</section>

		<section class="panel" aria-labelledby="activity-title">
			<h2 id="activity-title">Qué está pasando <span>lo que el relay sabe ahora</span></h2>
			<pre class="log" id="log" role="log" aria-label="Actividad del relay">${escapeHtml(
				activity.length > 0 ? activity.join("\n") : "El relay todavía no registró actividad.",
			)}</pre>
			<div class="pad" style="padding-top:8px">
				${kv([
					["version", relay.version ?? "—"],
					...(relayUpdateNotice(relay.version) ? [["actualización", relayUpdateNotice(relay.version)]] : []),
					["moneda de 429", warp.modeSource === "env" ? "fijada por entorno" : "desde config"],
				])}
			</div>
		</section>
	</div>

	<section class="panel" aria-labelledby="models-title">
		<h2 id="models-title">Modelos <span>${models.length > 0 ? `${models.length} en el catálogo` : "catálogo sin datos"} · mismo egress para todos</span></h2>
		<table>
			<thead><tr>
				<th scope="col">modelo</th><th scope="col">hosts</th><th scope="col">estado</th><th scope="col" class="r">p50</th>
			</tr></thead>
			<tbody>${modelRows}</tbody>
		</table>
	</section>
</main>

<script>
	// The page never claims an outcome it did not receive: every message below is
	// the relay's own text, and a failure is shown as a failure.
	const announcer = document.getElementById("announcer");
	const clock = document.getElementById("clock");
	let chosen = null;

	function announce(text) {
		announcer.textContent = text;
	}

	async function post(path, body) {
		const res = await fetch(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body ?? {}),
		});
		return res.json().catch(() => ({ ok: false, title: "Respuesta ilegible", lines: ["El relay no respondió JSON."] }));
	}

	document.querySelectorAll("[data-mode]").forEach((button) => {
		button.addEventListener("click", () => {
			chosen = button.dataset.mode;
			document.querySelectorAll("[data-mode]").forEach((other) => {
				other.setAttribute("aria-pressed", String(other === button));
			});
			document.getElementById("mode-hint").textContent =
				chosen === "on"
					? "on fuerza todo por WARP: si WARP falla, la llamada falla con 502."
					: "Pulsá Aplicar para escribir " + chosen + " en la configuración.";
		});
	});

	document.getElementById("apply").addEventListener("click", async () => {
		if (!chosen) return announce("Elegí un modo primero.");
		const result = await post("${PANEL_PATH}/mode", { mode: chosen });
		announce((result.title ?? "") + " " + (result.lines ?? []).join(" "));
		if (result.ok) setTimeout(refresh, 400);
	});

	let chosenExit = null;

	document.querySelectorAll("[data-exit-mode]").forEach((button) => {
		button.addEventListener("click", () => {
			chosenExit = button.dataset.exitMode;
			document.querySelectorAll("[data-exit-mode]").forEach((other) => {
				other.setAttribute("aria-pressed", String(other === button));
			});
			document.getElementById("exit-hint").textContent =
				"Pulsá Aplicar reparto para escribir " + chosenExit + " en la configuración.";
		});
	});

	document.getElementById("apply-exit").addEventListener("click", async () => {
		if (!chosenExit) return announce("Elegí un reparto de salidas primero.");
		const result = await post("${PANEL_PATH}/exit-mode", { mode: chosenExit });
		announce((result.title ?? "") + " " + (result.lines ?? []).join(" "));
		if (result.ok) setTimeout(refresh, 400);
	});

	const maxButton = document.getElementById("apply-max-exits");
	if (maxButton) {
		maxButton.addEventListener("click", async () => {
			const input = document.getElementById("max-exits");
			const result = await post("${PANEL_PATH}/max-exits", { max: String(input?.value ?? "").trim() });
			announce((result.title ?? "") + " " + (result.lines ?? []).join(" "));
			if (result.ok) setTimeout(refresh, 400);
		});
	}

	const poolButton = document.getElementById("apply-pool-size");
	if (poolButton) {
		poolButton.addEventListener("click", async () => {
			const input = document.getElementById("pool-size");
			const result = await post("${PANEL_PATH}/pool-size", { size: String(input?.value ?? "").trim() });
			announce((result.title ?? "") + " " + (result.lines ?? []).join(" "));
			if (result.ok) setTimeout(refresh, 400);
		});
	}

	document.getElementById("recycle").addEventListener("click", async (event) => {
		const button = event.currentTarget;
		if (button.dataset.armed !== "yes") {
			button.dataset.armed = "yes";
			button.textContent = "Confirmar: rota los exits ahora";
			return;
		}
		button.dataset.armed = "no";
		button.textContent = "Reciclando…";
		const result = await post("${PANEL_PATH}/recycle");
		announce((result.title ?? "") + " " + (result.lines ?? []).join(" "));
		setTimeout(refresh, 400);
	});

	const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
	function winText(ms) {
		const s = Math.max(0, Math.round(Number(ms ?? 0) / 1000));
		if (s === 0) return "libre";
		if (s < 60) return s + " s";
		const h = Math.floor(s / 3600);
		const m = Math.round((s % 3600) / 60);
		return h > 0 ? h + " h " + m + " min" : m + " min";
	}
	function setVal(id, text, tone) {
		const el = document.getElementById(id);
		if (!el) return;
		const changed = el.textContent !== text;
		el.textContent = text;
		el.className = "v" + (tone ? " " + tone : "");
		if (changed) {
			el.classList.add("tick");
			setTimeout(() => el.classList.remove("tick"), 750);
		}
	}
	function beat() {
		const live = document.getElementById("live");
		if (!live) return;
		live.classList.remove("beat");
		void live.offsetWidth;
		live.classList.add("beat");
	}
	function renderLive(state) {
		const relay = state.relay ?? {};
		const warp = state.warp ?? {};
		const models = Array.isArray(state.models) ? state.models : [];
		setVal("i-relay", (relay.port ?? "—") + " " + (relay.ok ? "up" : "caído"), relay.ok ? "ok" : "bad");
		const exits = Number(warp.exitsUsable ?? 0);
		setVal("i-warp", (warp.port ?? "—") + " · " + exits + (exits === 1 ? " exit" : " exits"), exits > 0 ? "ok" : "bad");
		setVal("i-mode", warp.mode ?? "off", "");
		const gate = relay.gate429 ?? null;
		setVal("i-egress", gate ? "parkeado " + winText(relay.localParkedForMs ?? 0) : "libre", gate ? "warn" : "ok");
		setVal("i-models", String(models.length || "—"), "");
		const total = Number(warp.terminal429s ?? 0);
		setVal("i-429", total + " terminal" + (total === 1 ? "" : "es"), total > 0 ? "bad" : "ok");
		const now = state.egress && state.egress.now;
		const nowBody = document.getElementById("egress-now-body");
		if (nowBody) {
			if (!now) nowBody.innerHTML = '<p class="hint">sin datos</p>';
			else {
				const parkedText = now.parked ? "parkeada " + winText(now.parkedForMs) : "disponible";
				const rows = now.kind === "warp"
					? [["salida actual", now.exitId ?? "—"], ["IP", now.ip ?? "—"], ["estado", parkedText]]
					: [["egress actual", "local (IP de la máquina)"], ["estado", parkedText]];
				nowBody.innerHTML = '<dl class="kv">' + rows.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") + "</dl>";
			}
		}
		const exitsBody = document.getElementById("exits-body");
		if (exitsBody) {
			if (!Array.isArray(state.exits) || state.exits.length === 0) exitsBody.innerHTML = '<p class="hint">sin datos</p>';
			else exitsBody.innerHTML = "<table><thead><tr><th>salida</th><th>estado</th><th>ip</th><th>usable</th><th>parqueada</th></tr></thead><tbody>" + state.exits.map((entry) => {
				const parks = Array.isArray(entry?.parkedByModel) ? entry.parkedByModel : [];
				const parkedText = Number(entry?.parkedForMs ?? 0) > 0 ? "sí · " + winText(entry.parkedForMs) : "no";
				const modelText = parks.length ? " (" + parks.map((m) => m.model + " " + winText(m.remainingMs)).join(" · ") + ")" : "";
				return "<tr><td>" + esc(entry?.id ?? "—") + "</td><td>" + esc(entry?.state ?? "—") + "</td><td>" + esc(entry?.ip ?? "—") + "</td><td>" + (entry?.usable ? "sí" : "no") + "</td><td>" + esc(parkedText + modelText) + "</td></tr>";
			}).join("") + "</tbody></table>";
		}
		const parkedBody = document.getElementById("parked-body");
		if (parkedBody) {
			if (!Array.isArray(state.parked)) parkedBody.innerHTML = '<p class="hint">sin datos</p>';
			else if (state.parked.length === 0) parkedBody.innerHTML = '<p class="hint">nada parqueado</p>';
			else parkedBody.innerHTML = "<table><thead><tr><th>egress</th><th>motivo</th><th>hits</th><th>ventana</th><th>por modelo</th></tr></thead><tbody>" + state.parked.map((entry) => {
				const ms = Array.isArray(entry?.models) ? entry.models : [];
				const modelText = ms.length ? ms.map((m) => m.model + " (" + winText(m.remainingMs) + ")").join(" · ") : "—";
				return "<tr><td>" + esc(entry?.egress ?? "—") + "</td><td>" + esc(entry?.reason ?? "—") + "</td><td>" + esc(entry?.hits ?? "—") + "</td><td>" + esc(winText(entry?.remainingMs)) + "</td><td>" + esc(modelText) + "</td></tr>";
			}).join("") + "</tbody></table>";
		}
	}
	async function refresh() {
		try {
			const res = await fetch("${PANEL_PATH}/state", { headers: { accept: "application/json" } });
			if (!res.ok) return;
			const state = await res.json();
			clock.textContent = new Date().toLocaleTimeString();
			renderLive(state);
			beat();
			announce("Estado actualizado.");
			return state;
		} catch {
			clock.textContent = "sin respuesta";
		}
	}
	setInterval(refresh, 2000);
	refresh();
</script>
</body>
</html>`;
}

/**
 * Answer one panel request, or return undefined to let the relay handle it.
 *
 * The panel owns only its own paths. `deps` is injected so the whole surface can
 * be tested without a socket: `loadState`, `setMode`, `setExitMode` and `recycle`
 * are the four things the page can do. The panel never writes the configuration
 * itself — not even for the exit mode, whose writer belongs to the relay.
 */
export async function handlePanel(request, deps) {
	const method = String(request.method ?? "GET").toUpperCase();
	const pathname = String(request.pathname ?? "");

	if (pathname === PANEL_PATH && method === "GET") {
		const state = await deps.loadState();
		return { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: renderPanel(state) };
	}

	if (pathname === `${PANEL_PATH}/state` && method === "GET") {
		return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(await deps.loadState()) };
	}

	if (pathname === `${PANEL_PATH}/mode` && method === "POST") {
		const mode = String(request.body?.mode ?? "").trim().toLowerCase();
		if (!PANEL_MODES.includes(mode)) {
			return {
				status: 400,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ok: false,
					title: "Modo inválido",
					lines: [`«${mode}» no es un modo. Elegí ${PANEL_MODES.join(", ")}.`],
				}),
			};
		}
		const result = await deps.setMode(mode);
		return { status: result?.ok === false ? 409 : 200, headers: { "content-type": "application/json" }, body: JSON.stringify(result) };
	}

	if (pathname === `${PANEL_PATH}/exit-mode` && method === "POST") {
		// Same discipline as `/panel/mode`: the value is normalized and checked here,
		// and an unknown value is refused before anything can be written.
		const value = String(request.body?.mode ?? "").trim().toLowerCase();
		const exitMode = normalizeWarpExitMode(value);
		if (!exitMode) {
			return {
				status: 400,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ok: false,
					title: "Reparto de salidas inválido",
					lines: [`«${value}» no es un reparto de salidas. Elegí ${WARP_EXIT_MODES.join(", ")}. Nada cambió.`],
				}),
			};
		}
		if (typeof deps.setExitMode !== "function") {
			return {
				status: 503,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ok: false,
					title: "Sin cablear",
					lines: ["Este relay no puede cambiar el reparto de salidas todavía. Nada cambió."],
				}),
			};
		}
		const result = await deps.setExitMode(exitMode);
		return { status: result?.ok === false ? 409 : 200, headers: { "content-type": "application/json" }, body: JSON.stringify(result) };
	}

	if (pathname === `${PANEL_PATH}/max-exits` && method === "POST") {
		// S2 (panel-vivo): a whole count of at least one, checked here before any
		// writer sees it. Anything else is refused and nothing is written.
		const raw = request.body?.max;
		const text = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
		const max = /^\d+$/.test(text) ? Number(text) : NaN;
		if (!Number.isInteger(max) || max < 1 || max > MAX_WARP_TUNING_VALUE) {
			return {
				status: 400,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ok: false,
					title: "Límite de salidas inválido",
					lines: [`«${String(raw ?? "")}» no es una cantidad de salidas. Tiene que ser un entero entre 1 y ${MAX_WARP_TUNING_VALUE}. Nada cambió.`],
				}),
			};
		}
		if (typeof deps.setMaxExits !== "function") {
			return {
				status: 503,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ok: false,
					title: "Sin cablear",
					lines: ["Este relay no puede cambiar el límite de salidas todavía. Nada cambió."],
				}),
			};
		}
		const result = await deps.setMaxExits(max);
		return { status: result?.ok === false ? 409 : 200, headers: { "content-type": "application/json" }, body: JSON.stringify(result) };
	}

	if (pathname === `${PANEL_PATH}/pool-size` && method === "POST") {
		// S2 (panel-vivo): the proxy's pool size. Checked here before the writer
		// sees it; the writer preserves every other key of the proxy config.
		const raw = request.body?.size;
		const text = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
		const size = /^\d+$/.test(text) ? Number(text) : NaN;
		if (!Number.isInteger(size) || size < 1 || size > MAX_WARP_TUNING_VALUE) {
			return {
				status: 400,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ok: false,
					title: "Tamaño de pool inválido",
					lines: [`«${String(raw ?? "")}» no es un tamaño de pool. Tiene que ser un entero entre 1 y ${MAX_WARP_TUNING_VALUE}. Nada cambió.`],
				}),
			};
		}
		if (typeof deps.setPoolSize !== "function") {
			return {
				status: 503,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ok: false,
					title: "Sin cablear",
					lines: ["Este relay no puede cambiar el tamaño del pool todavía. Nada cambió."],
				}),
			};
		}
		const result = await deps.setPoolSize(size);
		return { status: result?.ok === false ? 409 : 200, headers: { "content-type": "application/json" }, body: JSON.stringify(result) };
	}

	if (pathname === `${PANEL_PATH}/recycle` && method === "POST") {
		const result = await deps.recycle();
		return { status: result?.ok === false ? 409 : 200, headers: { "content-type": "application/json" }, body: JSON.stringify(result) };
	}

	return undefined;
}