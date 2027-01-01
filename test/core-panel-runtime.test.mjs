// The console's inline script, run in a small DOM stub so its live updates and
// action feedback are observed instead of assumed: the page must reflect what
// /panel/state publishes, show an honest error when a POST fails, keep a button
// disabled while its request is pending, and let Reciclar be cancelled.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const scratch = mkdtempSync(join(tmpdir(), "pfb-panel-runtime-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;
for (const name of ["PI_FREE_BRIDGE_WARP_MODE", "RELAY_WARP_MODE", "FREE_BRIDGE_STATE_DIR"]) {
	delete process.env[name];
}

const { PANEL_PATH, renderPanel } = await import("../core/panel.mjs");

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

class FakeElement {
	constructor(tag = "div", id = "") {
		this.tagName = tag;
		this.id = id;
		this.textContent = "";
		this.innerHTML = "";
		this.className = "";
		this.value = "";
		this.disabled = false;
		this.attrs = new Map();
		this.dataset = {};
		this.listeners = new Map();
		this.children = [];
		this.style = {};
		this.offsetWidth = 1;
		const classes = new Set();
		this.classList = {
			add: (name) => classes.add(name),
			remove: (name) => classes.delete(name),
			contains: (name) => classes.has(name),
		};
	}
	setAttribute(name, value) {
		this.attrs.set(name, String(value));
	}
	getAttribute(name) {
		return this.attrs.has(name) ? this.attrs.get(name) : null;
	}
	removeAttribute(name) {
		this.attrs.delete(name);
	}
	addEventListener(type, fn) {
		const list = this.listeners.get(type) ?? [];
		list.push(fn);
		this.listeners.set(type, list);
	}
	appendChild(child) {
		this.children.push(child);
		return child;
	}
	remove() {
		this.removed = true;
	}
	async click() {
		if (this.disabled) return;
		for (const fn of [...(this.listeners.get("click") ?? [])]) {
			const result = fn({ target: this, preventDefault() {} });
			if (result && typeof result.then === "function") await result;
		}
	}
}

function liveState(overrides = {}) {
	return {
		relay: { ok: true, port: 8788, version: "0.9.2", gate429: null, localParkedForMs: 0, ...overrides.relay },
		warp: {
			port: 8789,
			mode: "auto",
			modeSource: "env",
			exitsUsable: 2,
			recycles: 1,
			crossExitAttempts: 0,
			terminal429s: 0,
			warpExitMode: "fifo",
			...overrides.warp,
		},
		models: [],
		activity: ["relay listo"],
		exits: [{ id: "exit-1", state: "healthy", ip: "2001:db8::1", usable: true, parkedForMs: 0, parkedByModel: [] }],
		parked: [],
		watchdog: {
			enabled: true,
			intervalSeconds: 60,
			model: "flint-v1.1-free",
			probes: 3,
			parks: 0,
			lastTickAt: 1700000000000,
			exits: { "exit-1": { status: "ok", parked: false } },
		},
		settings: {
			warpMaxExits: 3,
			warpPoolSize: 4,
			warpPoolSizeSource: "proxy",
			warpPool: { minParkSecondsToReplace: 600, minUsableExits: 1, maxReplacesPerTick: 2 },
			...overrides.settings,
		},
	};
}

function buildRuntime(initialState) {
	const elements = new Map();
	const byId = (id) => {
		if (!elements.has(id)) elements.set(id, new FakeElement("div", id));
		return elements.get(id);
	};
	const modeButtons = ["off", "auto", "on"].map((mode) => {
		const button = new FakeElement("button", `mode-${mode}`);
		button.dataset.mode = mode;
		return button;
	});
	const exitButtons = ["default", "fifo", "parallel"].map((mode) => {
		const button = new FakeElement("button", `exit-${mode}`);
		button.dataset.exitMode = mode;
		return button;
	});
	const selects = {
		"[data-mode]": modeButtons,
		"[data-exit-mode]": exitButtons,
		".model-filter": [],
		"#models-tbody tr[data-name]": [],
	};
	const docListeners = new Map();
	const document = {
		activeElement: null,
		getElementById: byId,
		querySelectorAll: (selector) => selects[selector] ?? [],
		createElement: (tag) => new FakeElement(tag),
		addEventListener(type, fn) {
			const list = docListeners.get(type) ?? [];
			list.push(fn);
			docListeners.set(type, list);
		},
		dispatchKey(key) {
			for (const fn of docListeners.get("keydown") ?? []) fn({ key });
		},
	};
	byId("mode-hint").textContent = "Elegir un modo no lo aplica hasta pulsar Aplicar.";
	byId("exit-hint").textContent = "Elegir un reparto no lo aplica hasta pulsar Aplicar reparto.";
	byId("apply").textContent = "Aplicar modo";
	byId("apply-pool-size").textContent = "Aplicar pool";
	byId("apply-max-exits").textContent = "Aplicar máximo";
	byId("apply-exit").textContent = "Aplicar reparto";
	byId("apply-warp-pool").textContent = "Guardar reemplazo";
	byId("watchdog-toggle").textContent = "Activar";
	byId("watchdog-toggle").setAttribute("aria-pressed", "false");
	byId("recycle").textContent = "Reciclar WARP";
	byId("sync").textContent = "Refrescar";
	byId("model-search").value = "";

	let currentState = initialState;
	const timers = new Map();
	let timerId = 1;
	const intervals = [];
	const fetchCalls = [];
	let pendingPost = null;
	const fetch = (url, options = {}) => {
		fetchCalls.push({ url, options });
		if (url.endsWith("/state")) {
			return Promise.resolve({ ok: true, status: 200, json: async () => currentState });
		}
		return new Promise((resolve, reject) => {
			pendingPost = { url, method: options.method, body: JSON.parse(options.body ?? "{}"), resolve, reject };
		});
	};
	const context = {
		document,
		navigator: { clipboard: { writeText: async () => {} } },
		fetch,
		console,
		setTimeout: (fn, ms) => {
			const id = timerId++;
			timers.set(id, { fn, ms });
			return id;
		},
		clearTimeout: (id) => timers.delete(id),
		setInterval: (fn, ms) => {
			intervals.push({ fn, ms });
			return 1;
		},
		clearInterval: () => {},
	};
	const html = renderPanel(initialState);
	const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
	assert.ok(script, "the panel ships its inline script");
	vm.runInNewContext(script, context, { filename: "panel-inline-script.js" });
	return {
		byId,
		document,
		modeButtons,
		exitButtons,
		fetchCalls,
		timers,
		intervals,
		setState: (next) => {
			currentState = next;
		},
		pending: () => pendingPost,
		clearPending: () => {
			pendingPost = null;
		},
	};
}

test("T3 S2: live refresh shows the published exit mode, pool source, versions and scoped tables", async () => {
	const runtime = buildRuntime(liveState());
	await tick();
	await tick();
	const { byId, modeButtons, exitButtons } = runtime;

	assert.match(byId("exit-current").innerHTML, /Reparto actual: <b>fifo<\/b>/);
	assert.equal(modeButtons.find((b) => b.dataset.mode === "auto").getAttribute("aria-pressed"), "true");
	assert.equal(modeButtons.find((b) => b.dataset.mode === "off").getAttribute("aria-pressed"), "false");
	assert.equal(exitButtons.find((b) => b.dataset.exitMode === "fifo").getAttribute("aria-pressed"), "true");
	assert.equal(exitButtons.find((b) => b.dataset.exitMode === "default").getAttribute("aria-pressed"), "false");
	assert.equal(byId("mode-hint").textContent, "Elegir un modo no lo aplica hasta pulsar Aplicar.");
	assert.equal(byId("exit-hint").textContent, "Elegir un reparto no lo aplica hasta pulsar Aplicar reparto.");
	assert.equal(byId("gauge-local-track").getAttribute("aria-valuenow"), "100");
	assert.equal(byId("gauge-warp-track").getAttribute("aria-valuetext"), "2 exits usables");
	assert.equal(byId("m-version").textContent, "0.9.2");
	assert.equal(byId("m-moneda").textContent, "fijada por entorno");
	assert.equal(byId("pool-size").value, "4");
	assert.equal(byId("max-exits").value, "3");
	assert.match(byId("pool-size-hint").textContent, /publicado por el proxy/);
	assert.match(byId("pool-size-hint").textContent, /caliente/);
	assert.match(byId("max-exits-hint").textContent, /hasta 3 salidas/);
	assert.match(byId("pool-min-park-hint").textContent, /600 s/);
	assert.equal(byId("watchdog-toggle").getAttribute("aria-pressed"), "true");
	assert.equal(byId("watchdog-toggle").textContent, "Desactivar");
	assert.match(byId("watchdog-exits").innerHTML, /<caption class='sr-only'>Último sondeo por salida WARP<\/caption>/);
	assert.match(byId("watchdog-exits").innerHTML, /<th scope='col'>salida<\/th>/);
	assert.match(byId("watchdog-exits").innerHTML, /exit-1/);
	assert.match(byId("exits-body").innerHTML, /<caption class='sr-only'>Salidas WARP y su estado<\/caption>/);
	assert.match(byId("exits-body").innerHTML, /<th scope='col'>parqueada<\/th>/);

	// A later poll that publishes a different mode and no exit mode corrects the controls.
	runtime.setState(
		liveState({
			warp: { mode: "on", warpExitMode: undefined },
			settings: { warpMaxExits: null, warpPoolSize: 5, warpPoolSizeSource: "config", warpPool: { minParkSecondsToReplace: 900, minUsableExits: 2, maxReplacesPerTick: 1 } },
		}),
	);
	await byId("sync").click();
	await tick();
	await tick();
	assert.equal(modeButtons.find((b) => b.dataset.mode === "on").getAttribute("aria-pressed"), "true");
	assert.equal(modeButtons.find((b) => b.dataset.mode === "auto").getAttribute("aria-pressed"), "false");
	assert.equal(exitButtons.every((b) => b.getAttribute("aria-pressed") === "false"), true);
	assert.match(byId("exit-current").innerHTML, /no está publicando/);
	assert.equal(byId("pool-size").value, "5");
	assert.match(byId("pool-size-hint").textContent, /\(configurado\)/);
	assert.match(byId("max-exits-hint").textContent, /sin límite/);
	assert.match(byId("pool-min-park-hint").textContent, /900 s/);
});

test("T3 S2: a slow pool action disables its button, restores it, and shows the relay's own result", async () => {
	const runtime = buildRuntime(liveState());
	await tick();
	await tick();
	const { byId, fetchCalls } = runtime;
	const button = byId("apply-pool-size");
	byId("pool-size").value = "6";
	fetchCalls.length = 0;

	const firstClick = button.click();
	assert.equal(fetchCalls.length, 1);
	assert.equal(fetchCalls[0].url, `${PANEL_PATH}/pool-size`);
	assert.deepEqual(runtime.pending().body, { size: "6" });
	assert.equal(button.disabled, true);
	assert.equal(button.getAttribute("aria-busy"), "true");
	assert.equal(button.textContent, "Aplicando en caliente…");

	await button.click();
	assert.equal(fetchCalls.length, 1, "a disabled button does not send a second request");

	runtime.pending().resolve({
		ok: true,
		status: 200,
		json: async () => ({ ok: true, title: "Pool actualizado en caliente", lines: ["Ahora trabaja con 6 salidas."] }),
	});
	await firstClick;
	await tick();
	assert.equal(button.disabled, false);
	assert.equal(button.getAttribute("aria-busy"), null);
	assert.equal(button.textContent, "Aplicar pool");
	assert.match(byId("announcer").textContent, /Pool actualizado en caliente/);
	const toast = byId("toasts").children.at(-1);
	assert.equal(toast.getAttribute("role"), "status");
	assert.match(toast.children[0].textContent, /Pool actualizado en caliente/);
});

test("T3 S2: an HTTP failure with no JSON is reported as a failure, not as success", async () => {
	const runtime = buildRuntime(liveState());
	await tick();
	await tick();
	const { byId } = runtime;
	const button = byId("apply-max-exits");
	byId("max-exits").value = "2";
	const click = button.click();
	runtime.pending().resolve({
		ok: false,
		status: 502,
		json: async () => {
			throw new Error("not json");
		},
	});
	await click;
	await tick();
	assert.equal(button.disabled, false);
	assert.equal(button.textContent, "Aplicar máximo");
	assert.match(byId("announcer").textContent, /Respuesta ilegible \(HTTP 502\)/);
	const toast = byId("toasts").children.at(-1);
	assert.equal(toast.getAttribute("role"), "alert");

	byId("pool-size").value = "8";
	const poolClick = byId("apply-pool-size").click();
	runtime.pending().reject(new Error("connect refused"));
	await poolClick;
	await tick();
	assert.match(byId("announcer").textContent, /No se pudo contactar al relay/);
	assert.match(byId("announcer").textContent, /connect refused/);
});

test("T3 S2: Reciclar needs confirmation, times out, cancels with Escape and never posts while busy", async () => {
	const runtime = buildRuntime(liveState());
	await tick();
	await tick();
	const { byId, fetchCalls } = runtime;
	const recycle = byId("recycle");
	fetchCalls.length = 0;

	await recycle.click();
	assert.equal(recycle.textContent, "Confirmar reciclado");
	assert.equal(recycle.getAttribute("aria-label"), "Confirmar reciclado de WARP");
	assert.equal(fetchCalls.length, 0, "the first click only arms the confirmation");
	const armedTimer = [...runtime.timers.values()].find((timer) => timer.ms === 5000);
	assert.ok(armedTimer, "arming schedules a timeout");
	armedTimer.fn();
	assert.equal(recycle.textContent, "Reciclar WARP");
	assert.equal(recycle.getAttribute("aria-label"), null);

	await recycle.click();
	runtime.document.dispatchKey("Escape");
	assert.equal(recycle.textContent, "Reciclar WARP");
	assert.equal(fetchCalls.length, 0, "Escape cancels without sending anything");

	await recycle.click();
	const confirmClick = recycle.click();
	assert.equal(fetchCalls.length, 1);
	assert.equal(fetchCalls[0].url, `${PANEL_PATH}/recycle`);
	assert.equal(recycle.disabled, true);
	assert.equal(recycle.getAttribute("aria-busy"), "true");
	assert.equal(recycle.textContent, "Reciclando…");
	await recycle.click();
	assert.equal(fetchCalls.length, 1, "a busy Reciclar does not send another request");
	runtime.pending().resolve({ ok: true, status: 202, json: async () => ({ ok: true, title: "Reciclado pedido", lines: [] }) });
	await confirmClick;
	await tick();
	assert.equal(recycle.disabled, false);
	assert.equal(recycle.getAttribute("aria-busy"), null);
	assert.equal(recycle.textContent, "Reciclar WARP");
	assert.match(byId("announcer").textContent, /Reciclado pedido/);
});

test("new config controls post watchdog interval/model and wire mode", async () => {
	const runtime = buildRuntime(liveState({ settings: { wireMode: "v2" } }));
	await tick();
	await tick();
	const { byId } = runtime;
	byId("watchdog-interval").value = "15";
	byId("watchdog-model").value = "m1";
	const saving = byId("apply-watchdog").click();
	await tick();
	assert.equal(runtime.pending().url, `${PANEL_PATH}/watchdog`);
	assert.deepEqual(runtime.pending().body, { intervalSeconds: "15", model: "m1" });
	runtime.pending().resolve({ ok: true, status: 200, json: async () => ({ ok: true, title: "Watchdog guardado", lines: [] }) });
	await saving;
	await tick();
	await tick();
	byId("wire-mode").value = "v1";
	const savingWire = byId("apply-wire-mode").click();
	await tick();
	assert.equal(runtime.pending().url, `${PANEL_PATH}/wire-mode`);
	assert.deepEqual(runtime.pending().body, { mode: "v1" });
	runtime.pending().resolve({ ok: true, status: 200, json: async () => ({ ok: true, title: "Modo de hilo escrito", lines: [] }) });
	await savingWire;
	await tick();
	assert.match(byId("announcer").textContent, /Modo de hilo escrito/);
});
