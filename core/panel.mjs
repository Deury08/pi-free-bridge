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
import { PANEL_PATH, WARP_EXIT_MODES, normalizeWarpExitMode } from "./menu.mjs";
export { PANEL_PATH };

/** Largest count the panel accepts for the exit cap or the proxy pool (S2). */
export const MAX_WARP_TUNING_VALUE = 64;
import { compareRelayVersion } from "./relay-install.mjs";
import { readPointer } from "./state.mjs";

/** Where the panel answers, relative to the relay's own origin. Defined in the
 *  shared menu model so the menu link and the panel route cannot disagree. */

/** The three modes the relay understands; anything else is refused. */
export const PANEL_MODES = ["off", "auto", "on"];
export const PANEL_WIRE_MODES = ["v1", "v2"];
export const MAX_WATCHDOG_INTERVAL_SECONDS = 86400;

/** The page's stylesheet, kept next to its markup so the pair can be read as one
 *  thing. Tokens are the mockup's: a dark console, monospace for numbers. */
const STYLE = `
:root{--bg:#06080b;--surface:#0c1016;--surface2:#111720;--line:#1e2836;--line2:#151d28;--control-line:#5d6e82;--text:#e2e8f0;--muted:#b6c2d2;--dim:#95a3b8;--ok:#34d399;--warn:#fbbf24;--bad:#fb7185;--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;--sans:Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 var(--sans);-webkit-font-smoothing:antialiased;overflow-wrap:break-word}
h1,h2,h3,p,dl,dd,dt{margin:0}
:focus-visible{outline:2px solid var(--ok);outline-offset:2px}
main:focus{outline:none}
::-webkit-scrollbar{width:8px;height:8px}
::-webkit-scrollbar-track{background:var(--bg)}
::-webkit-scrollbar-thumb{background:var(--line);border-radius:9999px}
.status,.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.skip{position:absolute;left:-9999px;top:0;z-index:60;padding:10px 14px;background:var(--surface2);color:var(--text);border:1px solid var(--ok);border-radius:8px}
.skip:focus{left:12px;top:12px}
.bar{position:sticky;top:0;z-index:30;display:flex;flex-wrap:wrap;align-items:center;gap:10px 18px;background:rgba(6,8,11,.92);backdrop-filter:blur(8px);border-bottom:1px solid var(--line);padding:10px 18px}
.brand{display:flex;align-items:center;gap:10px}
.brand h1{font:600 14px var(--mono);letter-spacing:-.2px}
.brand p{font:12px var(--mono);color:var(--dim)}
.dot{position:relative;display:inline-flex;width:10px;height:10px}
.dot .core{position:relative;display:inline-flex;width:10px;height:10px;border-radius:9999px;background:var(--ok)}
.dot .ping{position:absolute;inset:0;border-radius:9999px;background:var(--ok);opacity:.55}
.dot.beat .ping{animation:beat .9s ease-out}
@keyframes beat{0%{transform:scale(1);opacity:.55}100%{transform:scale(2.8);opacity:0}}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-left:auto}
.chip{border:1px solid var(--line2);background:var(--surface);border-radius:9px;padding:5px 10px;display:flex;flex-direction:column;gap:1px;min-width:88px}
.chip .k{font:11px var(--mono);text-transform:uppercase;letter-spacing:.08em;color:var(--dim)}
.chip .v{font:600 13px var(--mono);font-variant-numeric:tabular-nums}
.v.ok{color:var(--ok)}.v.warn{color:var(--warn)}.v.bad{color:var(--bad)}
.v.tick{animation:flash .7s ease-out}
@keyframes flash{0%{filter:brightness(2.4)}100%{filter:none}}
.actions{display:flex;align-items:center;gap:8px}
.clock{text-align:right}
.clock .k{display:block;font:11px var(--mono);text-transform:uppercase;letter-spacing:.08em;color:var(--dim)}
.clock .v{font:12px var(--mono);color:var(--muted)}
button{font:13px var(--mono);cursor:pointer;background:var(--surface2);color:var(--text);border:1px solid var(--control-line);border-radius:8px;padding:8px 13px;min-height:38px;transition:background .15s,border-color .15s,transform .05s}
button:hover{border-color:#8b9eb5;background:#182131}
button:active{transform:scale(.99)}
button:disabled{opacity:.6;cursor:wait}
button.ok{border-color:rgba(52,211,153,.4);background:rgba(52,211,153,.14);color:#a7f3d0}
button.bad{border-color:rgba(251,113,133,.45);background:rgba(251,113,133,.12);color:#fecdd3}
input[type=number],input[type=search],select{font:13px var(--mono);background:var(--bg);color:var(--text);border:1px solid var(--control-line);border-radius:8px;padding:8px 10px;min-height:38px;max-width:100%}
input[type=number]{width:9ch;min-width:8ch}
select{cursor:pointer;min-width:8ch}
input::placeholder{color:var(--dim)}
main{max-width:1440px;margin:0 auto;padding:18px;display:grid;gap:14px}
.cols{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:14px}
.cols>section.panel[data-section="status"]{grid-column:span 7}
.cols>section.panel[data-section="config"]{grid-column:span 5}
.cols>section.panel[data-section="activity"]{grid-column:span 4}
.cols>section.panel[data-section="models"]{grid-column:span 8}
section.panel{background:var(--surface);border:1px solid var(--line);border-radius:14px;min-width:0;display:flex;flex-direction:column;overflow:hidden}
section.panel>h2{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:4px 8px;padding:12px 16px;border-bottom:1px solid var(--line2);font:600 12px var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--text)}
section.panel>h2 span{font-weight:400;letter-spacing:0;text-transform:none;color:var(--muted);font-size:12px}
.pad{padding:16px;display:grid;gap:12px;flex:1}
.note{border:1px solid rgba(251,191,36,.3);background:rgba(69,26,3,.28);border-radius:10px;padding:12px;font-size:13px;line-height:1.55;color:#fde68a}
.note b{color:#fef3c7;display:block;margin-bottom:3px}
.note .hint{display:block;margin-top:6px;color:rgba(253,230,138,.75)}
.note.calm{border-color:rgba(52,211,153,.3);background:rgba(6,78,59,.22);color:#a7f3d0}
.note.calm b{color:#d1fae5}
.gauge{display:grid;gap:5px}
.gauge .label{display:flex;flex-wrap:wrap;gap:4px 8px;justify-content:space-between;font:12px var(--mono);color:var(--muted)}
.gauge .track{height:8px;background:var(--surface2);border-radius:9999px;overflow:hidden}
.gauge .fill{height:100%;border-radius:9999px;background:var(--ok);transition:width .5s ease}
.gauge .fill.warn{background:var(--warn)}.gauge .fill.bad{background:var(--bad)}
.meta{display:grid;grid-template-columns:1fr 1fr;gap:8px 16px;border:1px solid var(--line2);background:rgba(6,8,11,.6);border-radius:10px;padding:12px;font:13px var(--mono)}
.meta dt{color:var(--dim);font-size:11.5px}
.meta dd{margin-top:2px;color:var(--text);font-weight:500}
.meta dd.ok{color:var(--ok)}.meta dd.warn{color:var(--warn)}
.meta .wide{grid-column:1/-1;display:flex;justify-content:space-between;border-top:1px solid var(--line2);padding-top:8px}
.kv{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:3px 12px;font:12px var(--mono)}
.kv dt{color:var(--muted)}.kv dd{text-align:right;font-weight:500}
.kv dd.ok{color:var(--ok)}.kv dd.warn{color:var(--warn)}.kv dd.bad{color:var(--bad)}
.sub{border-top:1px solid var(--line2);padding-top:12px;display:grid;gap:8px}
.sub h3{font:600 11px var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--muted)}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.row label,.row .field-label{flex:1 1 100%;color:var(--muted);font:12px var(--mono);line-height:1.4}
.cfg{display:grid;gap:12px;align-content:start}
.cfg-group{border:1px solid var(--line2);background:rgba(6,8,11,.38);border-radius:12px;padding:12px;display:grid;gap:10px}
.cfg-group>h3{font:600 11px var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--muted)}
.field{display:grid;gap:6px;min-width:0}
.field>label,.field>.field-label{color:var(--muted);font:12px var(--mono);line-height:1.4}
.field-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr));gap:10px}
.control{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.control input[type=number],.control input[type=search],.control select{flex:1 1 120px;width:auto;min-width:0}
.control button{flex:0 0 auto}
.watchdog-state{border:1px solid var(--line2);background:rgba(6,8,11,.5);border-radius:10px;padding:10px 12px;display:grid;gap:4px}
.modes{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(140px,100%),1fr));gap:8px}
.modes button{display:flex;flex-direction:column;gap:3px;text-align:left;padding:11px;min-height:60px}
.modes button .m{font:600 13px var(--mono)}
.modes button .d{font:12px var(--sans);color:var(--muted);line-height:1.4}
.modes button[aria-pressed="true"]{border-color:rgba(52,211,153,.5);background:rgba(6,78,59,.28)}
.modes button[aria-pressed="true"] .m{color:#6ee7b7}
.hint{font:13px var(--sans);color:var(--muted);line-height:1.5}
.badge{font:11.5px var(--mono);border:1px solid rgba(56,189,248,.3);background:rgba(14,165,233,.1);color:#7dd3fc;border-radius:7px;padding:3px 8px}
.pill{font:11.5px var(--mono);border:1px solid var(--line);border-radius:7px;padding:3px 8px;color:var(--muted)}
.log{margin:0;padding:12px;background:var(--bg);border:1px solid var(--line2);border-radius:10px;font:12px/1.6 var(--mono);color:var(--muted);max-height:min(240px,40vh);overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%}
table{width:100%;border-collapse:collapse;font:13px var(--mono)}
th{padding:9px 12px;text-align:left;font-weight:500;font-size:12px;letter-spacing:.09em;text-transform:uppercase;color:var(--dim);border-bottom:1px solid var(--line2);background:rgba(6,8,11,.5)}
td{padding:9px 12px;border-bottom:1px solid var(--line2);vertical-align:top;color:var(--text)}
th.r,td.r{text-align:right;font-variant-numeric:tabular-nums}
.t{padding:1px 7px;border-radius:9999px;font-size:11px;border:1px solid var(--line);color:var(--muted)}
.t.ok{color:var(--ok);border-color:rgba(52,211,153,.4)}.t.warn{color:var(--warn);border-color:rgba(251,191,36,.4)}.t.bad{color:var(--bad);border-color:rgba(251,113,133,.4)}
.tools{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.toasts{position:fixed;right:16px;bottom:16px;z-index:40;display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:min(420px,calc(100vw - 32px));pointer-events:none}
.toast{border:1px solid var(--line);background:var(--surface2);border-radius:10px;padding:10px 12px;font:12px var(--mono);box-shadow:0 8px 30px rgba(0,0,0,.45);pointer-events:auto}
.toast.ok{border-color:rgba(52,211,153,.45)}.toast.bad{border-color:rgba(251,113,133,.5)}
.toast b{display:block;margin-bottom:2px}
@media(max-width:1100px){.cols{grid-template-columns:1fr}.cols>section.panel{grid-column:1/-1}}
@media(max-width:900px){.bar{position:static;padding:12px;gap:10px 12px}.chips{margin-left:0;width:100%;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}.chip{min-width:0}.actions{margin-left:0;width:100%;justify-content:space-between}}
@media(max-width:700px){main{padding:12px;gap:12px}.cols{gap:12px}.chips{grid-template-columns:repeat(2,minmax(0,1fr))}.brand h1{font-size:14px}.pad{padding:12px;gap:12px}section.panel{border-radius:12px}section.panel>h2{padding:12px}.meta{grid-template-columns:1fr}.meta .wide{grid-column:auto}.modes{grid-template-columns:1fr}.field-grid{grid-template-columns:1fr}.cfg-group{padding:10px}.row input[type=number],.row input[type=search],.row select,.control input[type=number],.control input[type=search],.control select{flex:1 1 100%;width:100%}button,input[type=number],input[type=search],select{min-height:44px}table{font-size:13px}th,td{padding:8px 10px}.tools{width:100%}.tools input[type=search]{flex:1 1 100%;min-height:44px}.toasts{left:12px;right:12px;bottom:12px;max-width:none;align-items:stretch}.toast{width:100%}.log{max-height:min(200px,35vh)}}
@media(max-width:380px){.chips{grid-template-columns:repeat(2,minmax(0,1fr))}.actions{flex-wrap:wrap}.row button,.control button{flex:1 1 100%}}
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

/** The version the pointer names, read from the file name. Reading only: the
 *  version check never executes the script it measures (S8). Accepts both the
 *  legacy slot (relays/relay-0.8.0.mjs) and the directory slot
 *  (relays/relay-0.8.5/relay.mjs). */
export function availableRelayVersion(pointer) {
	const script = pointer?.relayScript;
	if (typeof script !== "string" || !script) return undefined;
	const named = /relay-([^/\\]+?)(?:\.mjs|\/relay\.mjs)$/.exec(script);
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
/**
 * The whole page. `state` is what the relay knows right now; nothing is invented
 * and a missing value is shown as missing, never as zero. The look follows
 * `puente_consola_mejorada.html` (dark console, sticky instrument bar, 3-column
 * grid) but the page loads nothing from outside: all styles live here.
 */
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
	const warpPool = settings && settings.warpPool && typeof settings.warpPool === "object" ? settings.warpPool : null;
	const poolMinPark = warpPool && Number.isFinite(warpPool.minParkSecondsToReplace) ? warpPool.minParkSecondsToReplace : null;
	const poolMinUsable = warpPool && Number.isFinite(warpPool.minUsableExits) ? warpPool.minUsableExits : null;
	const poolMaxReplaces = warpPool && Number.isFinite(warpPool.maxReplacesPerTick) ? warpPool.maxReplacesPerTick : null;
	const poolSource = settings && typeof settings.warpPoolSizeSource === "string" ? settings.warpPoolSizeSource : null;
	const exitRows = Array.isArray(state.exits) ? state.exits : null;
	const parkedRows = Array.isArray(state.parked) ? state.parked : null;
	// The default-on watchdog: setting plus the last tick's per-exit probe state.
	const watchdog = state.watchdog && typeof state.watchdog === "object" ? state.watchdog : null;
	const watchdogEnabled = watchdog ? watchdog.enabled !== false : true;
	const watchdogInterval = watchdog && Number.isFinite(Number(watchdog.intervalSeconds))
		? Math.max(1, Math.round(Number(watchdog.intervalSeconds)))
		: 60;
	const watchdogModel = watchdog && typeof watchdog.model === "string" ? watchdog.model : "";
	const wireMode = settings && PANEL_WIRE_MODES.includes(settings.wireMode) ? settings.wireMode : null;
	const watchdogExits = watchdog && watchdog.exits && typeof watchdog.exits === "object" ? Object.entries(watchdog.exits) : [];
	const watchdogLine = !watchdog
		? "El relay no publica el watchdog."
		: watchdogEnabled
			? `Activo · sondeo cada ${watchdog.intervalSeconds} s · modelo ${watchdog.model || "(sin modelo)"}`
			: "Apagado.";
	const watchdogStats = watchdog
		? `${watchdog.probes ?? 0} sondas · ${watchdog.parks ?? 0} parqueos · última ${watchdog.lastTickAt ? new Date(watchdog.lastTickAt).toISOString() : "—"}${watchdog.lastError ? ` · error: ${watchdog.lastError}` : ""}`
		: "sin datos";
	const watchdogTable = `<div class="table-wrap" id="watchdog-exits" role="region" aria-label="Sondeos del watchdog" tabindex="0"><table><caption class="sr-only">Último sondeo por salida WARP</caption><thead><tr><th scope="col">salida</th><th scope="col">último sondeo</th></tr></thead><tbody>${
						watchdogExits.length === 0
							? `<tr><td colspan="2" class="hint">Sin sondas todavía.</td></tr>`
							: watchdogExits
									.map(([id, entry]) => `<tr><td>${escapeHtml(id)}</td><td>${escapeHtml(String(entry?.status ?? "—"))}${entry?.parked ? " · parqueada" : ""}</td></tr>`)
									.join("")
					}</tbody></table></div>`;
	const egress = state.egress && typeof state.egress === "object" ? state.egress : null;
	const egressNow = egress && egress.now && typeof egress.now === "object" ? egress.now : null;
	const egressLocal = egress && egress.local && typeof egress.local === "object" ? egress.local : null;
	const egressNowRows = egressNow
		? egressNow.kind === "warp"
			? [
					["salida actual", egressNow.exitId ?? "—"],
					["IP", egressNow.ip ?? "—"],
					["estado", egressNow.parked ? `parkeada ${humanWindow(egressNow.parkedForMs)}` : "disponible", egressNow.parked ? "warn" : "ok"],
					...(egressLocal
						? [
								["IP local", egressLocal.ip ?? "sin comprobar"],
								[
									"estado local",
									Number(egressLocal.parkedForMs ?? 0) > 0
										? `parkeada ${humanWindow(egressLocal.parkedForMs)}`
										: "disponible",
									Number(egressLocal.parkedForMs ?? 0) > 0 ? "warn" : "ok",
								],
								[
									"IP local comprobada",
									Number.isFinite(egressLocal.ipCheckedAt)
										? `hace ${humanWindow(Math.max(0, Date.now() - egressLocal.ipCheckedAt))}`
										: "—",
								],
							]
						: []),
				]
			: [
					["egress actual", egressNow.ip ? `local (${egressNow.ip})` : "local (IP de la máquina)"],
					["estado", egressNow.parked ? `parkeada ${humanWindow(egressNow.parkedForMs)}` : "disponible", egressNow.parked ? "warn" : "ok"],
					[
						"IP comprobada",
						Number.isFinite(egressNow.ipCheckedAt)
							? `hace ${humanWindow(Math.max(0, Date.now() - egressNow.ipCheckedAt))}`
							: "—",
					],
				]
		: null;
	const egressNowBlock = egressNowRows
		? `<div id="egress-now-body">${kv(egressNowRows)}</div>`
		: `<div id="egress-now-body"><p class="hint">sin datos</p></div>`;
	const exitsBlock =
		exitRows === null || exitRows.length === 0
			? `<div id="exits-body" class="table-wrap" role="region" aria-label="Salidas WARP" tabindex="0"><p class="hint">sin datos</p></div>`
			: `<div id="exits-body" class="table-wrap" role="region" aria-label="Salidas WARP" tabindex="0"><table>
			<caption class="sr-only">Salidas WARP y su estado</caption>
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
			? `<div id="parked-body" class="table-wrap" role="region" aria-label="Egress parkeados" tabindex="0"><p class="hint">sin datos</p></div>`
			: parkedRows.length === 0
				? `<div id="parked-body" class="table-wrap" role="region" aria-label="Egress parkeados" tabindex="0"><p class="hint">nada parqueado</p></div>`
				: `<div id="parked-body" class="table-wrap" role="region" aria-label="Egress parkeados" tabindex="0"><table>
			<caption class="sr-only">Egress parkeados por cuota</caption>
			<thead><tr><th scope="col">egress</th><th scope="col">motivo</th><th scope="col">hits</th><th scope="col">ventana</th><th scope="col">por modelo</th></tr></thead>
			<tbody>${parkedRows
				.map((entry) => {
					const perModel = Array.isArray(entry?.models) ? entry.models : [];
					const modelText = perModel.length > 0 ? perModel.map((m) => `${m.model} (${humanWindow(m.remainingMs)})`).join(" · ") : "—";
					return `<tr><td>${escapeHtml(entry?.egress ?? "—")}</td><td>${escapeHtml(entry?.reason ?? "—")}</td><td class="r">${escapeHtml(entry?.hits ?? "—")}</td><td class="r">${escapeHtml(humanWindow(entry?.remainingMs))}</td><td>${escapeHtml(modelText)}</td></tr>`;
				})
				.join("")}</tbody></table></div>`;

	const instrument = (label, value, tone, id) =>
		`<div class="chip"><span class="k">${escapeHtml(label)}</span><span class="v${tone ? ` ${tone}` : ""}"${id ? ` id="${id}"` : ""}>${escapeHtml(value)}</span></div>`;

	const gateNote = gate
		? `<div class="note" id="gate-note"><b>El egress local se quedó sin cuota.</b>
			El relay lo tiene parkeado ${escapeHtml(humanWindow(parked))} y prefiere WARP. Sin exits frescos,
			los modelos gratis devuelven 429 aunque el cableado esté bien.
			<span class="hint">gate429 · ${escapeHtml(gate.cause ?? "desconocido")}</span></div>`
		: `<div class="note calm" id="gate-note"><b>El egress local puede usarse.</b> No hay castigo activo.</div>`;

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
					.map((model) => {
						const isFree = /free/i.test(`${model.id ?? ""} ${model.status ?? ""}`);
						return `<tr data-name="${escapeHtml(String(model.id ?? "").toLowerCase())}" data-free="${isFree}">
					<td>${escapeHtml(model.id)}</td>
					<td>${escapeHtml(model.hosts ?? "—")}</td>
					<td><span class="t ${escapeHtml(model.tone ?? "")}">${escapeHtml(model.status ?? "sin datos")}</span></td>
					<td class="r">${escapeHtml(model.latency ?? "—")}</td>
				</tr>`;
					})
					.join("");

	const notice = relayUpdateNotice(relay.version);

	return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Puente · Consola</title>
<style>${STYLE}</style>
</head>
<body data-panel>
<a class="skip" href="#main">Saltar al contenido</a>
<p class="status" role="status" aria-live="polite" id="announcer"></p>

<header class="bar" aria-label="Estado al instante">
	<div class="brand">
		<span class="dot" id="pulse" aria-hidden="true"><span class="ping"></span><span class="core" id="live"></span></span>
		<div><h1>Puente · Consola</h1><p>relay local · estado en vivo</p></div>
	</div>
	<div class="chips">
		${instrument("relay", `${relay.port ?? "—"} ${relay.ok ? "up" : "caído"}`, relay.ok ? "ok" : "bad", "i-relay")}
		${instrument("warp", `${warp.port ?? "—"} · ${exits} ${exits === 1 ? "exit" : "exits"}`, exits > 0 ? "ok" : "bad", "i-warp")}
		${instrument("modo", mode, "", "i-mode")}
		${instrument("egress local", gate ? `parkeado ${humanWindow(parked)}` : "libre", gate ? "warn" : "ok", "i-egress")}
		${instrument("modelos", String(models.length || "—"), "", "i-models")}
		${instrument("429", `${Number(warp.terminal429s ?? 0)} terminal${Number(warp.terminal429s ?? 0) === 1 ? "" : "es"}`, Number(warp.terminal429s ?? 0) > 0 ? "bad" : "ok", "i-429")}
	</div>
	<div class="actions">
		<button type="button" id="sync" title="Pedir el estado al relay ahora">Actualizar</button>
		<div class="clock"><span class="k">actualizado</span><span class="v" id="clock">ahora</span></div>
	</div>
</header>
<div class="toasts" id="toasts" role="status" aria-live="polite" aria-atomic="true"></div>

<main id="main" tabindex="-1">
	<div class="cols">
		<section class="panel" data-section="status" aria-labelledby="egress-title">
			<h2 id="egress-title">Estado y egress <span>de dónde sale cada llamada y qué está pasando</span></h2>
			<div class="pad">
				${gateNote}
				<div class="gauge">
					<div class="label"><span id="gauge-local-label">cuota local</span><span id="gauge-local-state" class="${gate ? "bad" : "ok"}" style="${gate ? "color:var(--bad)" : "color:var(--ok)"}">${gate ? "parkeada" : "disponible"}</span></div>
					<div class="track" id="gauge-local-track" role="progressbar" aria-labelledby="gauge-local-label" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${gate ? 0 : 100}" aria-valuetext="${gate ? "parkeada" : "disponible"}"><div class="fill ${gate ? "bad" : "ok"}" id="gauge-local" style="width:${gate ? "2%" : "100%"}"></div></div>
				</div>
				<div class="gauge">
					<div class="label"><span id="gauge-warp-label">exits WARP usables</span><span id="gauge-warp-state">${exits}</span></div>
					<div class="track" id="gauge-warp-track" role="progressbar" aria-labelledby="gauge-warp-label" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${exits > 0 ? 100 : 0}" aria-valuetext="${exits} ${exits === 1 ? "exit usable" : "exits usables"}"><div class="fill ${exits > 0 ? "ok" : "bad"}" id="gauge-warp" style="width:${exits > 0 ? "100%" : "2%"}"></div></div>
				</div>
				<dl class="meta">
					<div><dt>modo efectivo</dt><dd id="m-mode">${escapeHtml(mode)}</dd></div>
					<div><dt>origen</dt><dd id="m-origin">${escapeHtml(warp.modeSource ?? "—")}</dd></div>
					<div><dt>reciclados</dt><dd id="m-recycled">${escapeHtml(String(warp.recycles ?? 0))}</dd></div>
					<div><dt>cross-exit</dt><dd id="m-cross">${escapeHtml(`${Number(warp.crossExitAttempts ?? 0)} intentos`)}</dd></div>
					<div class="wide"><dt>ventana de parqueo</dt><dd id="m-window" class="${gate ? "warn" : "ok"}">${escapeHtml(humanWindow(parked))}</dd></div>
				</dl>
				<div class="row">
					<button class="bad" type="button" id="recycle" aria-describedby="recycle-hint">Reciclar WARP</button>
				</div>
				<p class="hint" id="recycle-hint">Reciclar rota los exits y puede cortar llamadas en curso. Pide confirmación.</p>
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

		<section class="panel" data-section="config" aria-labelledby="config-title">
			<h2 id="config-title">Configuración <span>cada cambio se aplica en caliente, sin reiniciar el relay</span></h2>
			<div class="pad cfg">
				<div class="cfg-group">
					<h3>WARP · modo y reparto</h3>
					<div class="field">
						<span class="field-label" id="mode-label">Modo WARP</span>
						<div class="modes" role="group" aria-label="Modo de WARP">
							${modeButton("off", "nunca sale por WARP")}
							${modeButton("auto", "tu IP primero, WARP al agotarse")}
							${modeButton("on", "todo por WARP, 502 si falla")}
						</div>
						<div class="row">
							<button type="button" id="apply">Aplicar modo</button>
						</div>
						<p class="hint" id="mode-hint">Elegir un modo no lo aplica: revisá y confirmá con Aplicar.</p>
					</div>
					<div class="sub">
						<h3>Reparto de salidas WARP</h3>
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
					</div>
				</div>

				<div class="cfg-group">
					<h3>Salidas WARP · cantidad</h3>
					<div class="field-grid">
						<div class="field">
							<label for="max-exits">Cuántas salidas usa el relay (1–64)</label>
							<div class="control">
								<input id="max-exits" type="number" min="1" max="64" step="1" inputmode="numeric" value="${maxExits === null ? "" : escapeHtml(String(maxExits))}" placeholder="sin límite" aria-describedby="max-exits-hint">
								<button type="button" id="apply-max-exits">Aplicar máximo</button>
							</div>
							<p class="hint" id="max-exits-hint">${
								maxExits !== null
									? `El relay usa hasta ${escapeHtml(String(maxExits))} ${maxExits === 1 ? "salida" : "salidas"} del pool WARP.`
									: settings
										? "El relay usa todas las salidas del pool (sin límite)."
										: "sin datos"
							}</p>
						</div>
						<div class="field">
							<label for="pool-size">Tamaño del pool del proxy WARP (1–64)</label>
							<div class="control">
								<input id="pool-size" type="number" min="1" max="64" step="1" inputmode="numeric" value="${poolSize === null ? "" : escapeHtml(String(poolSize))}" placeholder="—" aria-describedby="pool-size-hint">
								<button type="button" id="apply-pool-size">Aplicar pool</button>
							</div>
							<p class="hint" id="pool-size-hint">${
								poolSize !== null
									? `El proxy WARP trabaja con ${escapeHtml(String(poolSize))} ${poolSize === 1 ? "salida" : "salidas"}${poolSource === "proxy" ? " (publicado por el proxy)" : " (configurado)"}. Al aplicar se cambia el pool en caliente si el proxy lo permite; la config queda guardada para el próximo reinicio.`
									: "El proxy no publicó su tamaño de pool. Escribí un número para fijarlo; se aplica en caliente si el proxy lo permite o al reiniciar."
							}</p>
						</div>
					</div>
				</div>

				<div class="cfg-group">
					<h3>Watchdog de salidas</h3>
					<div class="field">
						<span class="field-label" id="watchdog-label">Sondear las salidas cada tanto y parkear las que dan 429</span>
						<div class="row">
							<button type="button" id="watchdog-toggle" aria-pressed="${watchdogEnabled}" aria-labelledby="watchdog-label watchdog-toggle" aria-describedby="watchdog-line watchdog-stats">${watchdogEnabled ? "Desactivar" : "Activar"}</button>
						</div>
						<p class="hint">Cada tick manda una petición mínima por cada salida usable con el modelo fijado; un 429 la parkea y pide otra si el proxy puede levantarla. Viene encendido por defecto.</p>
					</div>
					<div class="field-grid">
						<div class="field">
							<label for="watchdog-interval">Cada cuánto sondea (segundos, 1–86400)</label>
							<input id="watchdog-interval" type="number" min="1" max="86400" step="1" inputmode="numeric" value="${escapeHtml(String(watchdogInterval))}" aria-describedby="watchdog-interval-hint">
							<p class="hint" id="watchdog-interval-hint">Intervalo entre sondeos del watchdog. Por defecto 60 s.</p>
						</div>
						<div class="field">
							<label for="watchdog-model">Modelo del watchdog</label>
							<input id="watchdog-model" type="search" value="${escapeHtml(watchdogModel)}" placeholder="vacío = primer modelo gratis" list="watchdog-models" aria-describedby="watchdog-model-hint">
							<datalist id="watchdog-models">${models.map((model) => `<option value="${escapeHtml(model.id ?? "")}"></option>`).join("")}</datalist>
							<p class="hint" id="watchdog-model-hint">Vacío usa el primer modelo gratis del catálogo.</p>
						</div>
					</div>
					<div class="row">
						<button type="button" id="apply-watchdog">Guardar watchdog</button>
					</div>
					<div class="watchdog-state">
						<p class="hint" id="watchdog-line">${escapeHtml(watchdogLine)}</p>
						<p class="hint" id="watchdog-stats">${escapeHtml(watchdogStats)}</p>
					</div>
					${watchdogTable}
				</div>

				<div class="cfg-group">
					<h3>Reemplazo de salidas parqueadas</h3>
					<p class="hint">Una salida parqueada se reemplaza solo si le queda más tiempo que el umbral y el reemplazo no rompe el piso de salidas usables. Un parqueo corto se espera.</p>
					<div class="field-grid">
						<div class="field">
							<label for="pool-min-park">Reemplazar si le queda más de (segundos)</label>
							<input id="pool-min-park" type="number" min="0" max="86400" step="1" inputmode="numeric" value="${poolMinPark === null ? "" : escapeHtml(String(poolMinPark))}" placeholder="600" aria-describedby="pool-min-park-hint">
						</div>
						<div class="field">
							<label for="pool-min-usable">Piso de salidas usables (0–100)</label>
							<input id="pool-min-usable" type="number" min="0" max="100" step="1" inputmode="numeric" value="${poolMinUsable === null ? "" : escapeHtml(String(poolMinUsable))}" placeholder="1" aria-describedby="pool-min-park-hint">
						</div>
						<div class="field">
							<label for="pool-max-replaces">Tope de reemplazos por tick (0–100)</label>
							<input id="pool-max-replaces" type="number" min="0" max="100" step="1" inputmode="numeric" value="${poolMaxReplaces === null ? "" : escapeHtml(String(poolMaxReplaces))}" placeholder="2" aria-describedby="pool-min-park-hint">
						</div>
					</div>
					<div class="row">
						<button type="button" id="apply-warp-pool">Aplicar reemplazo</button>
					</div>
					<p class="hint" id="pool-min-park-hint">${poolMinPark !== null ? `Hoy: reemplaza parqueos de más de ${escapeHtml(String(poolMinPark))} s; piso ${escapeHtml(String(poolMinUsable))}; tope ${escapeHtml(String(poolMaxReplaces))} por tick.` : "Sin datos del relay."}</p>
				</div>

				<div class="cfg-group">
					<h3>Avanzado · modo de hilo</h3>
					<div class="field">
						<label for="wire-mode">Formato de peticiones al gate (v1 / v2)</label>
						<div class="control">
							<select id="wire-mode" aria-describedby="wire-mode-hint">
								<option value=""${wireMode === null ? " selected" : ""} disabled>sin datos</option>
								<option value="v1"${wireMode === "v1" ? " selected" : ""}>v1</option>
								<option value="v2"${wireMode === "v2" ? " selected" : ""}>v2</option>
							</select>
							<button type="button" id="apply-wire-mode">Aplicar modo de hilo</button>
						</div>
						<p class="hint" id="wire-mode-hint">${wireMode ? `Modo actual: ${escapeHtml(wireMode)}. ` : ""}v2 agrega el formato nuevo de las peticiones al gate; se aplica en la próxima petición. Si RELAY_WIRE_MODE está fijado por entorno, el relay rechaza el cambio.</p>
					</div>
				</div>
			</div>
		</section>

		<section class="panel" data-section="activity" aria-labelledby="activity-title">
			<h2 id="activity-title">Actividad <span>lo que el relay sabe ahora</span></h2>
			<div class="pad">
				<div class="tools">
					<button type="button" id="copy-log" title="Copiar la actividad al portapapeles">Copiar</button>
					<span class="pill" id="activity-count">${activity.length > 0 ? `${activity.length} líneas` : "sin líneas"}</span>
				</div>
				<pre class="log" id="log" role="log" aria-label="Actividad del relay">${escapeHtml(
					activity.length > 0 ? activity.join("\n") : "El relay todavía no registró actividad.",
				)}</pre>
				<dl class="meta">
					<div><dt>version</dt><dd id="m-version">${escapeHtml(relay.version ?? "—")}</dd></div>
					<div><dt>moneda de 429</dt><dd id="m-moneda">${escapeHtml(warp.modeSource === "env" ? "fijada por entorno" : "desde config")}</dd></div>
					${notice ? `<div class="wide"><dt>actualización</dt><dd id="m-notice">${escapeHtml(notice)}</dd></div>` : ""}
				</dl>
			</div>
		</section>

		<section class="panel" data-section="models" aria-labelledby="models-title">
			<h2 id="models-title">Modelos <span id="models-summary">${models.length > 0 ? `${models.length} en el catálogo` : "catálogo sin datos"} · mismo egress para todos</span></h2>
			<div class="pad" style="padding-bottom:0">
				<div class="tools">
					<input type="search" id="model-search" placeholder="buscar modelo…" aria-label="Buscar modelo">
					<span class="tools" role="group" aria-label="Filtrar catálogo">
						<button type="button" class="model-filter" data-filter="all" aria-pressed="true">Todos</button>
						<button type="button" class="model-filter" data-filter="free" aria-pressed="false">Free</button>
					</span>
					<span class="pill" id="model-count">${models.length} ${models.length === 1 ? "visible" : "visibles"}</span>
				</div>
			</div>
			<div class="table-wrap" role="region" aria-label="Catálogo de modelos" tabindex="0">
				<table>
					<caption class="sr-only">Modelos disponibles, hosts y estado</caption>
					<thead><tr>
						<th scope="col">modelo</th><th scope="col">hosts</th><th scope="col">estado</th><th scope="col" class="r">p50</th>
					</tr></thead>
					<tbody id="models-tbody">${modelRows}</tbody>
				</table>
			</div>
		</section>
	</div>
</main>

<script>
	// The page never claims an outcome it did not receive: every message below is
	// the relay's own text, and a failure is shown as a failure.
	const announcer = document.getElementById("announcer");
	const clock = document.getElementById("clock");
	const pulse = document.getElementById("pulse");
	const toasts = document.getElementById("toasts");
	let chosen = null;
	let chosenExit = null;
	const MODES = ["off", "auto", "on"];
	const EXIT_MODES = ["default", "fifo", "parallel"];
	const WIRE_MODES = ["v1", "v2"];
	const modeHintDefault = document.getElementById("mode-hint")?.textContent ?? "";
	const exitHintDefault = document.getElementById("exit-hint")?.textContent ?? "";

	function announce(text) {
		announcer.textContent = text;
	}

	function esc(value) {
		return String(value ?? "")
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;");
	}

	function winText(ms) {
		const seconds = Math.max(0, Math.round(Number(ms ?? 0) / 1000));
		if (seconds === 0) return "libre";
		if (seconds < 60) return seconds + " s";
		const hours = Math.floor(seconds / 3600);
		const minutes = Math.round((seconds % 3600) / 60);
		if (hours > 0) return hours + " h " + minutes + " min";
		return minutes + " min";
	}

	function showToast(result) {
		const toast = document.createElement("div");
		toast.className = "toast " + (result.ok ? "ok" : "bad");
		toast.setAttribute("role", result.ok ? "status" : "alert");
		const title = document.createElement("b");
		title.textContent = result.title ?? (result.ok ? "Listo" : "Falló");
		toast.appendChild(title);
		const lines = Array.isArray(result.lines) ? result.lines : [];
		if (lines.length > 0) {
			const body = document.createElement("span");
			body.textContent = lines.join(" ");
			toast.appendChild(body);
		}
		toasts.appendChild(toast);
		setTimeout(() => toast.remove(), result.ok ? 4500 : 8000);
	}

	function setBusy(button, busy, label) {
		if (!button) return;
		if (busy) {
			if (button.disabled) return;
			button.dataset.idleLabel = button.textContent;
			button.disabled = true;
			button.setAttribute("aria-busy", "true");
			if (label) button.textContent = label;
			return;
		}
		button.disabled = false;
		button.removeAttribute("aria-busy");
		if (button.dataset.idleLabel) {
			button.textContent = button.dataset.idleLabel;
			delete button.dataset.idleLabel;
		}
	}

	function setHtml(host, html) {
		if (!host) return;
		if (host.dataset.lastHtml === html) return;
		host.dataset.lastHtml = html;
		host.innerHTML = html;
	}

	function setVal(id, text, tone) {
		const el = document.getElementById(id);
		if (!el) return;
		if (el.textContent !== text) {
			el.textContent = text;
			el.classList.add("tick");
			setTimeout(() => el.classList.remove("tick"), 800);
		}
		if (tone !== undefined) el.className = "v" + (tone ? " " + tone : "");
	}

	function beat() {
		pulse.classList.remove("beat");
		void pulse.offsetWidth;
		pulse.classList.add("beat");
	}

	async function post(path, body) {
		try {
			const res = await fetch(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body ?? {}),
			});
			let data = null;
			try {
				data = await res.json();
			} catch {
				data = null;
			}
			if (!data || typeof data !== "object") {
				return { ok: false, title: "Respuesta ilegible (HTTP " + res.status + ")", lines: ["El relay no respondió JSON."] };
			}
			if (!res.ok && data.ok !== false) {
				return { ok: false, title: data.title ?? "Error HTTP " + res.status, lines: Array.isArray(data.lines) ? data.lines : [] };
			}
			return data;
		} catch (error) {
			return { ok: false, title: "No se pudo contactar al relay", lines: [String(error?.message ?? error)] };
		}
	}

	function renderTable(caption, headers, rowsHtml) {
		const head = headers
			.map((header) => "<th scope='col'" + (header.right ? " class='r'" : "") + ">" + esc(header.label) + "</th>")
			.join("");
		return (
			"<table><caption class='sr-only'>" +
			esc(caption) +
			"</caption><thead><tr>" +
			head +
			"</tr></thead><tbody>" +
			rowsHtml +
			"</tbody></table>"
		);
	}

	function renderExits(rows) {
		const host = document.getElementById("exits-body");
		if (!host) return;
		if (!Array.isArray(rows) || rows.length === 0) {
			setHtml(host, '<p class="hint">sin datos</p>');
			return;
		}
		let bodyHtml = "";
		for (const entry of rows) {
			const parks = Array.isArray(entry && entry.parkedByModel) ? entry.parkedByModel : [];
			const parkedText = Number((entry && entry.parkedForMs) ?? 0) > 0 ? "sí · " + winText(entry.parkedForMs) : "no";
			const modelText = parks.length > 0 ? " (" + parks.map((m) => m.model + " " + winText(m.remainingMs)).join(" · ") + ")" : "";
			bodyHtml += "<tr><td>" + esc(entry && entry.id) + "</td><td>" + esc(entry && entry.state) + "</td><td>" + esc(entry && entry.ip) + "</td><td>" + (entry && entry.usable ? "sí" : "no") + "</td><td>" + esc(parkedText + modelText) + "</td></tr>";
		}
		setHtml(
			host,
			renderTable(
				"Salidas WARP y su estado",
				[
					{ label: "salida" },
					{ label: "estado" },
					{ label: "ip" },
					{ label: "usable" },
					{ label: "parqueada" },
				],
				bodyHtml,
			),
		);
	}

	function renderParked(rows) {
		const host = document.getElementById("parked-body");
		if (!host) return;
		if (!Array.isArray(rows)) {
			setHtml(host, '<p class="hint">sin datos</p>');
			return;
		}
		if (rows.length === 0) {
			setHtml(host, '<p class="hint">nada parqueado</p>');
			return;
		}
		let bodyHtml = "";
		for (const entry of rows) {
			const perModel = Array.isArray(entry && entry.models) ? entry.models : [];
			const modelText = perModel.length > 0 ? perModel.map((m) => m.model + " (" + winText(m.remainingMs) + ")").join(" · ") : "—";
			bodyHtml += "<tr><td>" + esc(entry && entry.egress) + "</td><td>" + esc(entry && entry.reason) + "</td><td class='r'>" + esc(entry && entry.hits) + "</td><td class='r'>" + esc(winText(entry && entry.remainingMs)) + "</td><td>" + esc(modelText) + "</td></tr>";
		}
		setHtml(
			host,
			renderTable(
				"Egress parkeados por cuota",
				[
					{ label: "egress" },
					{ label: "motivo" },
					{ label: "hits", right: true },
					{ label: "ventana", right: true },
					{ label: "por modelo" },
				],
				bodyHtml,
			),
		);
	}

	function renderWatchdogExits(entries) {
		const host = document.getElementById("watchdog-exits");
		if (!host) return;
		const list = entries && typeof entries === "object" ? Object.entries(entries) : [];
		const bodyHtml =
			list.length === 0
				? "<tr><td colspan='2' class='hint'>Sin sondas todavía.</td></tr>"
				: list
						.map(
							([id, entry]) =>
								"<tr><td>" +
								esc(id) +
								"</td><td>" +
								esc(String(entry?.status ?? "—")) +
								(entry?.parked ? " · parqueada" : "") +
								"</td></tr>",
						)
						.join("");
		setHtml(
			host,
			renderTable("Último sondeo por salida WARP", [{ label: "salida" }, { label: "último sondeo" }], bodyHtml),
		);
	}

	function renderEgressNow(now, local) {
		const host = document.getElementById("egress-now-body");
		if (!host) return;
		if (!now) {
			setHtml(host, '<p class="hint">sin datos</p>');
			return;
		}
		const checkedAt = typeof now.ipCheckedAt === "number" && Number.isFinite(now.ipCheckedAt) ? now.ipCheckedAt : NaN;
		const checkedText = Number.isFinite(checkedAt) ? "hace " + winText(Math.max(0, Date.now() - checkedAt)) : "—";
		const localCheckedAt = local && typeof local === "object" && typeof local.ipCheckedAt === "number" && Number.isFinite(local.ipCheckedAt) ? local.ipCheckedAt : NaN;
		const rows = now.kind === "warp"
			? [
				["salida actual", now.exitId ?? "—"],
				["IP", now.ip ?? "—"],
				["estado", now.parked ? "parkeada " + winText(now.parkedForMs) : "disponible", now.parked ? "warn" : "ok"],
				...(local && typeof local === "object"
					? [
						["IP local", local.ip ?? "sin comprobar"],
						[
							"estado local",
							Number(local.parkedForMs ?? 0) > 0 ? "parkeada " + winText(local.parkedForMs) : "disponible",
							Number(local.parkedForMs ?? 0) > 0 ? "warn" : "ok",
						],
						[
							"IP local comprobada",
							Number.isFinite(localCheckedAt)
								? "hace " + winText(Math.max(0, Date.now() - localCheckedAt))
								: "—",
						],
					]
					: []),
			]
			: [
				["egress actual", now.ip ? "local (" + now.ip + ")" : "local (IP de la máquina)"],
				["estado", now.parked ? "parkeada " + winText(now.parkedForMs) : "disponible", now.parked ? "warn" : "ok"],
				["IP comprobada", checkedText],
			];
		let html = '<dl class="kv">';
		for (const row of rows) {
			const tone = row[2] ?? "";
			html += "<dt>" + esc(row[0]) + "</dt><dd" + (tone ? " class='" + tone + "'" : "") + ">" + esc(row[1]) + "</dd>";
		}
		setHtml(host, html + "</dl>");
	}

	function renderLive(state) {
		if (!state || typeof state !== "object") return;
		const relay = state.relay ?? {};
		const warp = state.warp ?? {};
		const models = Array.isArray(state.models) ? state.models : [];
		const gate = relay.gate429 ?? null;
		const parked = Number(relay.localParkedForMs ?? 0);
		const exits = Number(warp.exitsUsable ?? 0);
		const mode = MODES.includes(warp.mode) ? warp.mode : "off";
		const settings = state.settings && typeof state.settings === "object" ? state.settings : null;
		beat();
		setVal("i-relay", (relay.port ?? "—") + " " + (relay.ok ? "up" : "caído"), relay.ok ? "ok" : "bad");
		setVal("i-warp", (warp.port ?? "—") + " · " + exits + " " + (exits === 1 ? "exit" : "exits"), exits > 0 ? "ok" : "bad");
		setVal("i-mode", mode, "");
		setVal("i-egress", gate ? "parkeado " + winText(parked) : "libre", gate ? "warn" : "ok");
		setVal("i-models", String(models.length || "—"), "");
		setVal("i-429", String(Number(warp.terminal429s ?? 0)) + " terminal" + (Number(warp.terminal429s ?? 0) === 1 ? "" : "es"), Number(warp.terminal429s ?? 0) > 0 ? "bad" : "ok");
		const localFill = document.getElementById("gauge-local");
		if (localFill) {
			localFill.className = "fill " + (gate ? "bad" : "ok");
			localFill.style.width = gate ? "2%" : "100%";
		}
		const localTrack = document.getElementById("gauge-local-track");
		if (localTrack) {
			localTrack.setAttribute("aria-valuenow", gate ? "0" : "100");
			localTrack.setAttribute("aria-valuetext", gate ? "parkeada" : "disponible");
		}
		const localState = document.getElementById("gauge-local-state");
		if (localState) {
			localState.textContent = gate ? "parkeada" : "disponible";
			localState.style.color = gate ? "var(--bad)" : "var(--ok)";
		}
		const warpFill = document.getElementById("gauge-warp");
		if (warpFill) {
			warpFill.className = "fill " + (exits > 0 ? "ok" : "bad");
			warpFill.style.width = exits > 0 ? "100%" : "2%";
		}
		const warpTrack = document.getElementById("gauge-warp-track");
		if (warpTrack) {
			warpTrack.setAttribute("aria-valuenow", exits > 0 ? "100" : "0");
			warpTrack.setAttribute("aria-valuetext", exits + " " + (exits === 1 ? "exit usable" : "exits usables"));
		}
		const warpState = document.getElementById("gauge-warp-state");
		if (warpState) warpState.textContent = String(exits);
		const setText = (id, text, tone) => {
			const el = document.getElementById(id);
			if (!el) return;
			el.textContent = text;
			if (tone) el.className = tone;
		};
		setText("m-mode", mode);
		setText("m-origin", warp.modeSource ?? "—");
		setText("m-recycled", String(warp.recycles ?? 0));
		setText("m-cross", Number(warp.crossExitAttempts ?? 0) + " intentos");
		setText("m-window", winText(parked), gate ? "warn" : "ok");
		setText("m-version", relay.version ?? "—");
		setText("m-moneda", warp.modeSource === "env" ? "fijada por entorno" : "desde config");
		const gateHost = document.getElementById("gate-note");
		if (gateHost) {
			gateHost.className = gate ? "note" : "note calm";
			if (gate) {
				gateHost.innerHTML = "<b>El egress local se quedó sin cuota.</b> El relay lo tiene parkeado " + esc(winText(parked)) + " y prefiere WARP. Sin exits frescos, los modelos gratis devuelven 429 aunque el cableado esté bien. <span class='hint'>gate429 · " + esc(gate.cause ?? "desconocido") + "</span>";
			} else {
				gateHost.innerHTML = "<b>El egress local puede usarse.</b> No hay castigo activo.";
			}
		}
		const activity = Array.isArray(state.activity) ? state.activity : [];
		const log = document.getElementById("log");
		if (log) log.textContent = activity.length > 0 ? activity.join("\\n") : "El relay todavía no registró actividad.";
		const count = document.getElementById("activity-count");
		if (count) count.textContent = activity.length > 0 ? activity.length + " líneas" : "sin líneas";
		renderExits(state.exits);
		renderParked(state.parked);
		renderEgressNow(
			state.egress && state.egress.now ? state.egress.now : null,
			state.egress && state.egress.local ? state.egress.local : null,
		);
		const maxInput = document.getElementById("max-exits");
		if (maxInput && document.activeElement !== maxInput) {
			maxInput.value = settings && Number.isInteger(settings.warpMaxExits) ? String(settings.warpMaxExits) : "";
		}
		const maxHint = document.getElementById("max-exits-hint");
		if (maxHint) {
			maxHint.textContent =
				settings && Number.isInteger(settings.warpMaxExits)
					? "El relay usa hasta " + settings.warpMaxExits + " " + (settings.warpMaxExits === 1 ? "salida" : "salidas") + " del pool WARP."
					: settings
						? "El relay usa todas las salidas del pool (sin límite)."
						: "sin datos";
		}
		const poolInput = document.getElementById("pool-size");
		if (poolInput && document.activeElement !== poolInput) {
			const value = settings && Number.isInteger(settings.warpPoolSize) && settings.warpPoolSize >= 1 ? settings.warpPoolSize : null;
			poolInput.value = value === null ? "" : String(value);
		}
		const poolHint = document.getElementById("pool-size-hint");
		if (poolHint) {
			const value = settings && Number.isInteger(settings.warpPoolSize) && settings.warpPoolSize >= 1 ? settings.warpPoolSize : null;
			const source = settings && settings.warpPoolSizeSource === "proxy" ? "proxy" : settings ? "config" : null;
			poolHint.textContent =
				value !== null
					? "El proxy WARP trabaja con " + value + " " + (value === 1 ? "salida" : "salidas") + (source === "proxy" ? " (publicado por el proxy)" : " (configurado)") + ". Al aplicar se cambia el pool en caliente si el proxy lo permite; la config queda guardada para el próximo reinicio."
					: "El proxy no publicó su tamaño de pool. Escribí un número para fijarlo; se aplica en caliente si el proxy lo permite o al reiniciar.";
		}
		if (settings && settings.warpPool && typeof settings.warpPool === "object") {
			for (const [id, key] of [["pool-min-park", "minParkSecondsToReplace"], ["pool-min-usable", "minUsableExits"], ["pool-max-replaces", "maxReplacesPerTick"]]) {
				const input = document.getElementById(id);
				if (input && document.activeElement !== input && Number.isFinite(settings.warpPool[key])) input.value = String(settings.warpPool[key]);
			}
			const poolSummary = document.getElementById("pool-min-park-hint");
			if (poolSummary) {
				const park = settings.warpPool.minParkSecondsToReplace;
				const usable = settings.warpPool.minUsableExits;
				const replaces = settings.warpPool.maxReplacesPerTick;
				poolSummary.textContent = Number.isFinite(park)
					? "Hoy: reemplaza parqueos de más de " + park + " s; piso " + usable + "; tope " + replaces + " por tick."
					: "Sin datos del relay.";
			}
		}
		if (!chosen) {
			document.querySelectorAll("[data-mode]").forEach((button) => {
				button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
			});
			const modeHint = document.getElementById("mode-hint");
			if (modeHint) modeHint.textContent = modeHintDefault;
		}
		const exitModePublished = typeof warp.warpExitMode === "string" && warp.warpExitMode.trim() !== "";
		const liveExitMode = EXIT_MODES.includes(warp.warpExitMode) ? warp.warpExitMode : null;
		if (!chosenExit) {
			document.querySelectorAll("[data-exit-mode]").forEach((button) => {
				button.setAttribute("aria-pressed", String(button.dataset.exitMode === liveExitMode));
			});
			const exitHint = document.getElementById("exit-hint");
			if (exitHint) exitHint.textContent = exitHintDefault;
		}
		const exitCurrent = document.getElementById("exit-current");
		if (exitCurrent) {
			exitCurrent.innerHTML = liveExitMode
				? "Reparto actual: <b>" + esc(liveExitMode) + "</b>"
				: exitModePublished
					? "El relay publica «" + esc(warp.warpExitMode) + "», que este panel no reconoce; los válidos son " + esc(EXIT_MODES.join(", ")) + "."
					: "El relay no está publicando el reparto de salidas: este panel no muestra un valor inventado.";
		}
		const wireSelect = document.getElementById("wire-mode");
		if (wireSelect && document.activeElement !== wireSelect) {
			wireSelect.value = settings && WIRE_MODES.includes(settings.wireMode) ? settings.wireMode : "";
		}
		const liveWire = settings && WIRE_MODES.includes(settings.wireMode) ? settings.wireMode : null;
		const wireHint = document.getElementById("wire-mode-hint");
		if (wireHint) {
			wireHint.textContent =
				(liveWire ? "Modo actual: " + liveWire + ". " : "Modo de hilo sin datos. ") +
				"v2 agrega el formato nuevo de las peticiones al gate; se aplica en la próxima petición. Si RELAY_WIRE_MODE está fijado por entorno, el relay rechaza el cambio.";
		}
		const wd = state.watchdog && typeof state.watchdog === "object" ? state.watchdog : null;
		const wdToggle = document.getElementById("watchdog-toggle");
		if (wd && wdToggle) {
			wdToggle.setAttribute("aria-pressed", wd.enabled !== false ? "true" : "false");
			wdToggle.textContent = wd.enabled !== false ? "Desactivar" : "Activar";
		}
		const wdIntervalInput = document.getElementById("watchdog-interval");
		if (wd && wdIntervalInput && document.activeElement !== wdIntervalInput && Number.isFinite(Number(wd.intervalSeconds))) {
			wdIntervalInput.value = String(Math.max(1, Math.round(Number(wd.intervalSeconds))));
		}
		const wdModelInput = document.getElementById("watchdog-model");
		if (wd && wdModelInput && document.activeElement !== wdModelInput) {
			wdModelInput.value = typeof wd.model === "string" ? wd.model : "";
		}
		const wdLine = document.getElementById("watchdog-line");
		if (wd && wdLine) {
			wdLine.textContent = wd.enabled
				? "Activo · sondeo cada " + wd.intervalSeconds + " s · modelo " + (wd.model || "(sin modelo)")
				: "Apagado.";
		}
		const wdStats = document.getElementById("watchdog-stats");
		if (wd && wdStats) {
			wdStats.textContent =
				(wd.probes ?? 0) + " sondas · " + (wd.parks ?? 0) + " parqueos · última " +
				(wd.lastTickAt ? new Date(wd.lastTickAt).toISOString() : "—") +
				(wd.lastError ? " · error: " + wd.lastError : "");
		}
		if (wd) renderWatchdogExits(wd.exits);
	}

	async function refresh() {
		try {
			const res = await fetch("${PANEL_PATH}/state");
			if (!res.ok) return;
			const state = await res.json();
			renderLive(state);
			const now = new Date();
			const pad = (n) => String(n).padStart(2, "0");
			clock.textContent = pad(now.getHours()) + ":" + pad(now.getMinutes()) + ":" + pad(now.getSeconds());
		} catch {
			// A refresh that cannot reach the relay leaves the last measured
			// values on screen: it never invents a state.
		}
	}

	function resultText(result) {
		return ((result.title ?? "") + " " + (result.lines ?? []).join(" ")).trim();
	}

	async function runAction(button, busyLabel, action) {
		if (button?.disabled) return null;
		setBusy(button, true, busyLabel);
		try {
			const result = await action();
			announce(resultText(result));
			showToast(result);
			if (result?.ok) setTimeout(refresh, 400);
			return result;
		} finally {
			setBusy(button, false);
		}
	}

	document.querySelectorAll("[data-mode]").forEach((button) => {
		button.addEventListener("click", () => {
			chosen = button.dataset.mode;
			document.querySelectorAll("[data-mode]").forEach((other) => {
				other.setAttribute("aria-pressed", String(other === button));
			});
			const hint = document.getElementById("mode-hint");
			if (hint) {
				hint.textContent =
					chosen === "on"
						? "on fuerza todo por WARP: si WARP falla, la llamada falla con 502."
						: "Pulsá Aplicar para escribir " + chosen + " en la configuración.";
			}
		});
	});

	const applyButton = document.getElementById("apply");
	if (applyButton) {
		applyButton.addEventListener("click", async () => {
			if (!chosen) return announce("Elegí un modo primero.");
			const target = chosen;
			const result = await runAction(applyButton, "Aplicando…", () => post("${PANEL_PATH}/mode", { mode: target }));
			if (result?.ok) chosen = null;
		});
	}

	document.querySelectorAll("[data-exit-mode]").forEach((button) => {
		button.addEventListener("click", () => {
			chosenExit = button.dataset.exitMode;
			document.querySelectorAll("[data-exit-mode]").forEach((other) => {
				other.setAttribute("aria-pressed", String(other === button));
			});
			const hint = document.getElementById("exit-hint");
			if (hint) hint.textContent = "Pulsá Aplicar reparto para escribir " + chosenExit + " en la configuración.";
		});
	});

	const applyExitButton = document.getElementById("apply-exit");
	if (applyExitButton) {
		applyExitButton.addEventListener("click", async () => {
			if (!chosenExit) return announce("Elegí un reparto de salidas primero.");
			const target = chosenExit;
			const result = await runAction(applyExitButton, "Aplicando…", () => post("${PANEL_PATH}/exit-mode", { mode: target }));
			if (result?.ok) chosenExit = null;
		});
	}

	const maxButton = document.getElementById("apply-max-exits");
	if (maxButton) {
		maxButton.addEventListener("click", async () => {
			const input = document.getElementById("max-exits");
			await runAction(maxButton, "Aplicando…", () => post("${PANEL_PATH}/max-exits", { max: String(input?.value ?? "").trim() }));
		});
	}

	const poolButton = document.getElementById("apply-pool-size");
	if (poolButton) {
		poolButton.addEventListener("click", async () => {
			const input = document.getElementById("pool-size");
			await runAction(poolButton, "Aplicando en caliente…", () => post("${PANEL_PATH}/pool-size", { size: String(input?.value ?? "").trim() }));
		});
	}

	const watchdogToggle = document.getElementById("watchdog-toggle");
	if (watchdogToggle) {
		watchdogToggle.addEventListener("click", async () => {
			const enabled = watchdogToggle.getAttribute("aria-pressed") !== "true";
			await runAction(watchdogToggle, enabled ? "Activando…" : "Desactivando…", () => post("${PANEL_PATH}/watchdog", { enabled }));
		});
	}

	const applyWatchdogButton = document.getElementById("apply-watchdog");
	if (applyWatchdogButton) {
		applyWatchdogButton.addEventListener("click", async () => {
			const intervalSeconds = document.getElementById("watchdog-interval")?.value ?? "";
			const model = document.getElementById("watchdog-model")?.value ?? "";
			await runAction(applyWatchdogButton, "Guardando…", () => post("${PANEL_PATH}/watchdog", { intervalSeconds, model }));
		});
	}

	const applyWireButton = document.getElementById("apply-wire-mode");
	if (applyWireButton) {
		applyWireButton.addEventListener("click", async () => {
			const target = String(document.getElementById("wire-mode")?.value ?? "").trim().toLowerCase();
			if (!WIRE_MODES.includes(target)) return announce("Elegí v1 o v2 primero.");
			await runAction(applyWireButton, "Aplicando…", () => post("${PANEL_PATH}/wire-mode", { mode: target }));
		});
	}

	const warpPoolButton = document.getElementById("apply-warp-pool");
	if (warpPoolButton) {
		warpPoolButton.addEventListener("click", async () => {
			const payload = {};
			for (const [id, key] of [["pool-min-park", "minParkSecondsToReplace"], ["pool-min-usable", "minUsableExits"], ["pool-max-replaces", "maxReplacesPerTick"]]) {
				const raw = String(document.getElementById(id)?.value ?? "").trim();
				if (raw !== "") payload[key] = Number(raw);
			}
			await runAction(warpPoolButton, "Aplicando…", () => post("${PANEL_PATH}/warp-pool", payload));
		});
	}

	const recycle = document.getElementById("recycle");
	if (recycle) {
		let recycleArmed = false;
		let recycleTimer = null;
		let recycleBusy = false;
		const disarmRecycle = () => {
			if (!recycleArmed) return false;
			recycleArmed = false;
			if (recycleTimer) {
				clearTimeout(recycleTimer);
				recycleTimer = null;
			}
			if (!recycleBusy) {
				recycle.textContent = "Reciclar WARP";
				recycle.removeAttribute("aria-label");
			}
			return true;
		};
		recycle.addEventListener("click", async () => {
			if (recycleBusy) return;
			if (!recycleArmed) {
				recycleArmed = true;
				recycle.textContent = "Confirmar reciclado";
				recycle.setAttribute("aria-label", "Confirmar reciclado de WARP");
				recycleTimer = setTimeout(disarmRecycle, 5000);
				announce("Pulsá de nuevo para confirmar el reciclado de WARP.");
				return;
			}
			recycleArmed = false;
			if (recycleTimer) {
				clearTimeout(recycleTimer);
				recycleTimer = null;
			}
			recycleBusy = true;
			recycle.disabled = true;
			recycle.setAttribute("aria-busy", "true");
			recycle.textContent = "Reciclando…";
			try {
				const result = await post("${PANEL_PATH}/recycle", {});
				announce(resultText(result));
				showToast(result);
				if (result?.ok) setTimeout(refresh, 400);
			} finally {
				recycleBusy = false;
				recycle.disabled = false;
				recycle.removeAttribute("aria-busy");
				recycle.textContent = "Reciclar WARP";
				recycle.removeAttribute("aria-label");
			}
		});
		document.addEventListener("keydown", (event) => {
			if (event.key === "Escape" && disarmRecycle()) announce("Reciclado cancelado.");
		});
	}

	const sync = document.getElementById("sync");
	if (sync) {
		sync.addEventListener("click", async () => {
			if (sync.disabled) return;
			sync.disabled = true;
			sync.setAttribute("aria-busy", "true");
			try {
				await refresh();
			} finally {
				sync.disabled = false;
				sync.removeAttribute("aria-busy");
			}
		});
	}

	const copyLog = document.getElementById("copy-log");
	if (copyLog) {
		copyLog.addEventListener("click", async () => {
			const log = document.getElementById("log");
			try {
				await navigator.clipboard.writeText(log?.textContent ?? "");
				showToast({ ok: true, title: "Actividad copiada" });
			} catch {
				showToast({ ok: false, title: "No se pudo copiar", lines: ["El navegador negó el portapapeles."] });
			}
		});
	}

	let activeFilter = "all";
	function applyModelFilter() {
		const query = String(document.getElementById("model-search")?.value ?? "").trim().toLowerCase();
		const rows = document.querySelectorAll("#models-tbody tr[data-name]");
		let visible = 0;
		rows.forEach((row) => {
			const name = row.dataset.name ?? "";
			const isFree = row.dataset.free === "true";
			const match = (activeFilter === "all" || isFree) && (query === "" || name.includes(query));
			row.style.display = match ? "" : "none";
			if (match) visible += 1;
		});
		const count = document.getElementById("model-count");
		if (count) count.textContent = visible + (visible === 1 ? " visible" : " visibles");
	}
	const search = document.getElementById("model-search");
	if (search) search.addEventListener("input", applyModelFilter);
	document.querySelectorAll(".model-filter").forEach((button) => {
		button.addEventListener("click", () => {
			activeFilter = button.dataset.filter ?? "all";
			document.querySelectorAll(".model-filter").forEach((other) => {
				other.setAttribute("aria-pressed", String(other === button));
			});
			applyModelFilter();
		});
	});

	refresh();
	setInterval(refresh, 2000);
</script>
</body>
</html>`;
}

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

	if (pathname === `${PANEL_PATH}/wire-mode` && method === "POST") {
		const value = String(request.body?.mode ?? "").trim().toLowerCase();
		if (!PANEL_WIRE_MODES.includes(value)) {
			return {
				status: 400,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ok: false,
					title: "Modo de hilo inválido",
					lines: [`«${value}» no es un modo de hilo. Elegí ${PANEL_WIRE_MODES.join(" o ")}. Nada cambió.`],
				}),
			};
		}
		if (typeof deps.setWireMode !== "function") {
			return {
				status: 503,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ok: false,
					title: "Sin cablear",
					lines: ["Este relay no puede cambiar el modo de hilo todavía. Nada cambió."],
				}),
			};
		}
		const result = await deps.setWireMode(value);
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

	if (pathname === `${PANEL_PATH}/watchdog` && method === "POST") {
		// A toggle or a partial setting: the relay's writer merges it over the value
		// it already has, so toggling never erases the model or the interval.
		const body = request.body && typeof request.body === "object" ? request.body : {};
		const payload = {};
		if (typeof body.enabled === "boolean") payload.enabled = body.enabled;
		if (body.intervalSeconds !== undefined) {
			const interval = Number(body.intervalSeconds);
			if (!Number.isFinite(interval) || interval < 1 || interval > MAX_WATCHDOG_INTERVAL_SECONDS) {
				return {
					status: 400,
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						ok: false,
						title: "Intervalo inválido",
						lines: [`«${String(body.intervalSeconds)}» no es un intervalo. Tiene que ser un número entero de segundos entre 1 y ${MAX_WATCHDOG_INTERVAL_SECONDS}. Nada cambió.`],
					}),
				};
			}
			payload.intervalSeconds = Math.floor(interval);
		}
		if (typeof body.model === "string") payload.model = body.model.trim();
		if (Object.keys(payload).length === 0) {
			return {
				status: 400,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ok: false, title: "Nada que cambiar", lines: ["Mandá enabled, intervalSeconds o model."] }),
			};
		}
		if (typeof deps.setWatchdog !== "function") {
			return {
				status: 503,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ok: false, title: "Sin cablear", lines: ["Este relay no puede cambiar el watchdog todavía. Nada cambió."] }),
			};
		}
		const result = await deps.setWatchdog(payload);
		return { status: result?.ok === false ? 409 : 200, headers: { "content-type": "application/json" }, body: JSON.stringify(result) };
	}

	if (pathname === `${PANEL_PATH}/warp-pool` && method === "POST") {
		const body = request.body && typeof request.body === "object" ? request.body : {};
		const payload = {};
		const limits = { minParkSecondsToReplace: [0, 86400], minUsableExits: [0, 100], maxReplacesPerTick: [0, 100] };
		for (const [key, [min, max]] of Object.entries(limits)) {
			if (body[key] === undefined) continue;
			const n = Number(body[key]);
			if (!Number.isFinite(n) || n < min || n > max) {
				return {
					status: 400,
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ ok: false, title: "Valor inválido", lines: [`${key}: «${String(body[key])}» tiene que ser un número entre ${min} y ${max}. Nada cambió.`] }),
				};
			}
			payload[key] = Math.floor(n);
		}
		if (Object.keys(payload).length === 0) {
			return {
				status: 400,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ok: false, title: "Nada que cambiar", lines: ["Mandá minParkSecondsToReplace, minUsableExits o maxReplacesPerTick."] }),
			};
		}
		if (typeof deps.setWarpPool !== "function") {
			return {
				status: 503,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ok: false, title: "Sin cablear", lines: ["Este relay no puede cambiar el reemplazo todavía. Nada cambió."] }),
			};
		}
		const result = await deps.setWarpPool(payload);
		return { status: result?.ok === false ? 409 : 200, headers: { "content-type": "application/json" }, body: JSON.stringify(result) };
	}

	if (pathname === `${PANEL_PATH}/recycle` && method === "POST") {
		const result = await deps.recycle();
		return { status: result?.ok === false ? 409 : 200, headers: { "content-type": "application/json" }, body: JSON.stringify(result) };
	}

	return undefined;
}
