// The console: the bridge's own interface, served by the relay.
//
// The layout is the artboard's (`design/bridge-web/02-consola-operador.html`),
// and the tests below pin what makes it trustworthy rather than pretty: it shows
// measured values, escapes everything that came from a config file, refuses a
// mode it does not understand instead of guessing, and never reports an outcome
// the relay did not return.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The panel imports `core/menu.mjs` for the exit-mode values, and that module
// pulls `core/relay.mjs`, which builds its paths from the home it resolves when
// it loads. The scratch directory is resolved *before* HOME moves, because
// `os.tmpdir()` honours it; nothing here reads or writes the real `~/.free-bridge`.
const scratch = mkdtempSync(join(tmpdir(), "pfb-core-panel-"));
const previousHome = process.env.HOME;
process.env.HOME = scratch;

// A mode inherited from the shell that runs the suite would decide these tests.
for (const name of ["PI_FREE_BRIDGE_WARP_MODE", "RELAY_WARP_MODE", "FREE_BRIDGE_STATE_DIR"]) {
	delete process.env[name];
}

const { PANEL_MODES, PANEL_PATH, escapeHtml, handlePanel, humanWindow, renderPanel, availableRelayVersion } = await import(
	"../core/panel.mjs"
);

test.after(() => {
	rmSync(scratch, { recursive: true, force: true });
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
});

function state(overrides = {}) {
	return {
		relay: { ok: true, port: 8788, version: "0.7.5", gate429: null, localParkedForMs: 0, ...overrides.relay },
		warp: {
			port: 8789,
			mode: "auto",
			modeSource: "env",
			exitsUsable: 2,
			recycles: 4,
			crossExitAttempts: 5,
			terminal429s: 1,
			...overrides.warp,
		},
		models: overrides.models ?? [
			{ id: "flint-v1.1-free", hosts: "Pi · opencode · CPAMC", status: "429 cuota", tone: "w", latency: "1,4 s" },
		],
		activity: overrides.activity ?? ["14:02:29 relay listening 127.0.0.1:8788"],
	};
}

test("S17: the console is one screen with a sticky instrument bar", () => {
	const html = renderPanel(state());
	assert.match(html, /class="bar"/, "the instrument bar is there");
	assert.match(html, /position:sticky/, "and it stays while the page scrolls");
	assert.equal((html.match(/class="panel"/g) ?? []).length, 4, "three columns and the catalogue share one screen");
	assert.match(html, /<main\b[^>]*>/, "the page has a main landmark");
	assert.match(html, /aria-live="polite"/, "and something announces changes to a screen reader");
});

test("S17: it shows what the relay measured, and a missing value as missing", () => {
	const html = renderPanel(state());
	assert.match(html, /8788 up/);
	assert.match(html, /auto/);
	assert.match(html, /5 intentos/);
	assert.match(html, /flint-v1\.1-free/);

	const empty = renderPanel({ relay: {}, warp: {}, models: [], activity: [] });
	assert.match(empty, /caído/, "an unknown relay is not shown as up");
	assert.match(empty, /El catálogo todavía no respondió/, "an empty catalogue says so");
	assert.doesNotMatch(empty, /0 en el catálogo/, "and does not turn missing data into a zero");
});

test("S17: the parked window is stated in words, not milliseconds", () => {
	assert.equal(humanWindow(0), "libre");
	assert.equal(humanWindow(45_000), "45 s");
	assert.equal(humanWindow(9 * 60_000), "9 min");
	assert.equal(humanWindow(3_600_000 + 2 * 60_000), "1 h 2 min");

	const parked = renderPanel(state({ relay: { gate429: { cause: "egress_parked" }, localParkedForMs: 35_880_000 } }));
	assert.match(parked, /9 h 58 min/, "the reader gets the window the artboard shows");
	assert.match(parked, /egress_parked/, "with the relay's own cause");
});

test("S17: everything that came from a config file is escaped", () => {
	const hostile = renderPanel({
		...state(),
		warp: { ...state().warp, mode: "auto", modeSource: '"><script>alert(1)</script>' },
		models: [{ id: "<img src=x onerror=alert(1)>", hosts: "\"quoted\"", status: "<b>x</b>", tone: '" onmouseover="x', latency: "1" }],
		activity: ["</pre><script>alert(2)</script>"],
	});
	assert.doesNotMatch(hostile, /<script>alert\(1\)<\/script>/, "no script tag survives from a value");
	assert.doesNotMatch(hostile, /<img src=x/, "and no tag either");
	assert.match(hostile, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, "it is shown as text instead");
	assert.doesNotMatch(hostile, /onmouseover="x"/, "attribute breakouts are escaped too");
});

test("S17: the page loads nothing from outside", () => {
	const html = renderPanel(state());
	assert.doesNotMatch(html, /(src|href)\s*=\s*["'](https?:)?\/\//, "no external URL of any kind");
	assert.doesNotMatch(html, /<link\b/, "no stylesheet fetch");
	assert.match(html, /prefers-reduced-motion/, "and motion is optional");
});

test("S17: a GET on /panel answers the page, and /panel/state answers JSON", async () => {
	const deps = { loadState: async () => state(), setMode: async () => ({ ok: true }), recycle: async () => ({ ok: true }) };

	const page = await handlePanel({ method: "GET", pathname: PANEL_PATH }, deps);
	assert.equal(page.status, 200);
	assert.match(page.headers["content-type"], /text\/html/);
	assert.match(page.body, /Puente · Consola/);

	const json = await handlePanel({ method: "GET", pathname: `${PANEL_PATH}/state` }, deps);
	assert.equal(json.status, 200);
	assert.match(json.headers["content-type"], /application\/json/);
	assert.equal(JSON.parse(json.body).warp.mode, "auto", "the state is the same object the page renders");
});

test("S17: a mode outside the three is refused and never written", async () => {
	let written = null;
	const deps = {
		loadState: async () => state(),
		setMode: async (mode) => {
			written = mode;
			return { ok: true, title: "Modo", lines: [mode] };
		},
		recycle: async () => ({ ok: true }),
	};

	for (const bad of ["", "ONN", "warp", null, "auto;rm -rf"]) {
		const response = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/mode`, body: { mode: bad } }, deps);
		assert.equal(response.status, 400, `«${bad}» must be refused`);
		const payload = JSON.parse(response.body);
		assert.equal(payload.ok, false);
		assert.match(payload.lines.join(" "), /off, auto, on/, "the refusal names the valid choices");
	}
	assert.equal(written, null, "and nothing reached the config writer");

	const accepted = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/mode`, body: { mode: "AUTO" } }, deps);
	assert.equal(accepted.status, 200, "a valid mode is accepted, in any case");
	assert.equal(written, "auto", "normalized before it is written");
	for (const mode of PANEL_MODES) {
		await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/mode`, body: { mode } }, deps);
		assert.equal(written, mode);
	}
});

test("S17: a refusal from the relay keeps its words and its status", async () => {
	const refusal = {
		ok: false,
		title: "No se pudo escribir el modo",
		lines: ["La configuración está en sólo lectura: /data/free-bridge/config.json"],
	};
	const deps = {
		loadState: async () => state(),
		setMode: async () => refusal,
		recycle: async () => refusal,
	};

	const mode = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/mode`, body: { mode: "on" } }, deps);
	assert.equal(mode.status, 409, "a refusal is not a success");
	assert.deepEqual(JSON.parse(mode.body), refusal, "the text is the relay's, untouched");

	const recycle = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/recycle` }, deps);
	assert.equal(recycle.status, 409);
	assert.deepEqual(JSON.parse(recycle.body), refusal);
});

test("S17: recycling goes through the relay's own action", async () => {
	let called = 0;
	const deps = {
		loadState: async () => state(),
		setMode: async () => ({ ok: true }),
		recycle: async () => {
			called += 1;
			return { ok: true, title: "WARP reciclado", lines: ["2 exits"] };
		},
	};
	const response = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/recycle` }, deps);
	assert.equal(response.status, 200);
	assert.equal(called, 1, "exactly once");
	assert.equal(JSON.parse(response.body).title, "WARP reciclado");
});

test("S17: the panel only owns its own paths", async () => {
	const deps = { loadState: async () => state(), setMode: async () => ({ ok: true }), recycle: async () => ({ ok: true }) };
	for (const pathname of ["/", "/health", "/v1/models", "/panel/unknown", "/panelx"]) {
		assert.equal(await handlePanel({ method: "GET", pathname }, deps), undefined, `${pathname} stays with the relay`);
	}
	assert.equal(
		await handlePanel({ method: "DELETE", pathname: `${PANEL_PATH}/mode` }, deps),
		undefined,
		"and an unsupported verb is not answered by the panel",
	);
});

test("S8: the console shows the exit mode the relay publishes, and marks it", () => {
	const html = renderPanel(state({ warp: { warpExitMode: "fifo" } }));
	assert.match(html, /Reparto de salidas WARP/, "the exit selection has its own heading");
	assert.match(html, /data-exit-mode="fifo"[^>]*aria-pressed="true"/, "the published value is the one marked");
	assert.doesNotMatch(html, /data-exit-mode="default"[^>]*aria-pressed="true"/, "the other values are not marked");
	assert.doesNotMatch(html, /data-exit-mode="parallel"[^>]*aria-pressed="true"/);
	assert.match(html, /Reparto actual: <b>fifo<\/b>/, "and it is stated in words a reader sees");
});

test("S8: without the field the console says so and never shows a default as configured", () => {
	const html = renderPanel(state());
	assert.match(html, /El relay no está publicando el reparto de salidas/, "an absent value is reported as absent");
	for (const value of ["default", "fifo", "parallel"]) {
		assert.doesNotMatch(
			html,
			new RegExp(`data-exit-mode="${value}"[^>]*aria-pressed="true"`),
			`${value} must not be presented as the configured value`,
		);
	}
	const visible = html.replace(/<script>[\s\S]*?<\/script>/g, "");
	assert.doesNotMatch(visible, /Reparto actual:/, "no value at all is claimed as the current one");
});

test("S8: a value the panel does not recognise is shown as unrecognised, not as a mode", () => {
	const html = renderPanel(state({ warp: { warpExitMode: "roundrobin" } }));
	assert.match(html, /El relay publica «roundrobin», que este panel no reconoce/);
	assert.match(html, /default, fifo, parallel/, "and it names the values it can show");
	for (const value of ["default", "fifo", "parallel"]) {
		assert.doesNotMatch(html, new RegExp(`data-exit-mode="${value}"[^>]*aria-pressed="true"`));
	}
});

test("S8: the per-exit distribution is stated as not shown, never drawn", () => {
	for (const warp of [{ warpExitMode: "parallel" }, {}]) {
		const html = renderPanel(state({ warp }));
		assert.match(
			html,
			/La distribución por salida no se muestra/,
			"the panel says plainly that the distribution is not shown",
		);
	}
});

test("S8: choosing an exit mode goes through the injected writer, normalized", async () => {
	let written = null;
	const deps = {
		loadState: async () => state({ warp: { warpExitMode: "default" } }),
		setMode: async () => ({ ok: true }),
		recycle: async () => ({ ok: true }),
		setExitMode: async (value) => {
			written = value;
			return { ok: true, title: `Reparto de salidas WARP: ${value}`, lines: ["Guardado."] };
		},
	};

	const response = await handlePanel(
		{ method: "POST", pathname: `${PANEL_PATH}/exit-mode`, body: { mode: " FIFO " } },
		deps,
	);
	assert.equal(response.status, 200);
	assert.equal(written, "fifo", "normalized before it is written");
	assert.deepEqual(JSON.parse(response.body), { ok: true, title: "Reparto de salidas WARP: fifo", lines: ["Guardado."] });

	for (const mode of ["default", "fifo", "parallel"]) {
		const each = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/exit-mode`, body: { mode } }, deps);
		assert.equal(each.status, 200);
		assert.equal(written, mode);
	}
});

test("S8: an exit mode outside the three is refused, and nothing is written", async () => {
	let calls = 0;
	const current = state({ warp: { warpExitMode: "default" } });
	const deps = {
		loadState: async () => current,
		setMode: async () => ({ ok: true }),
		recycle: async () => ({ ok: true }),
		setExitMode: async () => {
			calls += 1;
			return { ok: true };
		},
	};

	for (const bad of ["", "fifoo", "DEFAULT!", null, undefined, "parallel;rm -rf", 0, "roundrobin"]) {
		const response = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/exit-mode`, body: { mode: bad } }, deps);
		assert.equal(response.status, 400, `«${String(bad)}» must be refused`);
		const payload = JSON.parse(response.body);
		assert.equal(payload.ok, false);
		assert.match(
			payload.lines.join(" "),
			/default, fifo, parallel/,
			"the refusal names the values that are valid",
		);
	}
	assert.equal(calls, 0, "and nothing reached the writer");

	const after = await handlePanel({ method: "GET", pathname: `${PANEL_PATH}/state` }, deps);
	assert.equal(JSON.parse(after.body).warp.warpExitMode, "default", "the state is unchanged afterwards");
});

test("S8: a relay that cannot change the exit mode says so instead of failing", async () => {
	const deps = {
		loadState: async () => state(),
		setMode: async () => ({ ok: true }),
		recycle: async () => ({ ok: true }),
	};
	const response = await handlePanel(
		{ method: "POST", pathname: `${PANEL_PATH}/exit-mode`, body: { mode: "fifo" } },
		deps,
	);
	assert.equal(response.status, 503, "an unwired relay is not a success and not a crash");
	const payload = JSON.parse(response.body);
	assert.equal(payload.ok, false);
	assert.match(payload.lines.join(" "), /Nada cambió/);
});

test("S8: a refusal from the relay keeps its words and its status", async () => {
	const refusal = {
		ok: false,
		title: "No se pudo guardar",
		lines: ["La configuración no se pudo escribir."],
	};
	const deps = {
		loadState: async () => state({ warp: { warpExitMode: "fifo" } }),
		setMode: async () => ({ ok: true }),
		recycle: async () => ({ ok: true }),
		setExitMode: async () => refusal,
	};
	const response = await handlePanel(
		{ method: "POST", pathname: `${PANEL_PATH}/exit-mode`, body: { mode: "parallel" } },
		deps,
	);
	assert.equal(response.status, 409, "a refusal is not a success");
	assert.deepEqual(JSON.parse(response.body), refusal, "the text is the relay's, untouched");
});

test("escapeHtml leaves text text", () => {
	assert.equal(escapeHtml(`<b>"a"&'b'</b>`), "&lt;b&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/b&gt;");
	assert.equal(escapeHtml(undefined), "");
});

test("a newer relay copy on disk is announced and never applied by the panel", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const { dirname, join } = await import("node:path");
	const { relayUpdateNotice } = await import("../core/panel.mjs");
	const { POINTER_PATH } = await import("../core/state.mjs");

	rmSync(POINTER_PATH, { force: true });
	assert.equal(relayUpdateNotice("0.7.5"), undefined, "no pointer, nothing to announce");

	mkdirSync(dirname(POINTER_PATH), { recursive: true });
	writeFileSync(
		POINTER_PATH,
		JSON.stringify({ version: 1, stateDir: join(scratch, "state"), relayScript: join("relays", "relay-9.9.9.mjs") }),
	);

	assert.equal(
		relayUpdateNotice("0.7.5"),
		"relay v9.9.9 disponible, se aplica al reiniciar",
		"a strictly newer copy waits for a restart",
	);
	assert.match(renderPanel(state()), /relay v9\.9\.9 disponible, se aplica al reiniciar/, "the line is on the panel");
	assert.equal(relayUpdateNotice("9.9.9"), undefined, "the same version is not news");
	assert.equal(relayUpdateNotice("9.9.10"), undefined, "an older copy is never a downgrade");
	rmSync(POINTER_PATH, { force: true });
});

test("S1: the console refreshes itself from /panel/state in place, never by reloading", () => {
	const html = renderPanel(state());
	assert.doesNotMatch(html, /location\.reload/, "normal refresh never reloads the page");
	assert.doesNotMatch(html, /http-equiv=["']refresh/i, "and there is no meta refresh");
	assert.match(html, /setInterval\(refresh,\s*2000\)/, "the poll runs every two seconds");
	assert.match(html, /fetch\([^)]*\/panel\/state/, "against the relay's own state route");
	assert.match(html, /aria-live="polite"/, "while keeping a live announcer");
});

test("S3/S4: the console renders the exits, parked entries and current egress", () => {
	const html = renderPanel({
		...state(),
		exits: [
			{
				id: "warp-a",
				state: "healthy",
				ip: "2a09:bac5:3057:aa::11:1eb",
				usable: true,
				parkedForMs: 0,
				parkedByModel: [],
			},
			{
				id: "warp-b",
				state: "in_use",
				ip: "2a09:bac1:2040:10::4",
				usable: false,
				parkedForMs: 540_000,
				parkedByModel: [{ model: "flint-v1.1-free", untilMs: Date.now() + 540_000, remainingMs: 540_000 }],
			},
		],
		parked: [
			{
				egress: "2a09:bac1:2040:10::4",
				exitId: "warp-b",
				reason: "gate_429",
				hits: 2,
				parkedUntil: Date.now() + 540_000,
				remainingMs: 540_000,
				models: [{ model: "flint-v1.1-free", untilMs: Date.now() + 540_000, remainingMs: 540_000 }],
			},
		],
		egress: {
			local: { key: "local", parkedForMs: 0, parkedByModel: [] },
			now: { kind: "warp", exitId: "warp-b", ip: "2a09:bac1:2040:10::4", parked: true, parkedForMs: 540_000 },
		},
	});

	assert.match(html, /Salidas/, "the exit list has its own section");
	assert.match(html, /warp-a/);
	assert.match(html, /2a09:bac5:3057:aa::11:1eb/);
	assert.match(html, /Parqueadas/);
	assert.match(html, /gate_429/, "the parked entry keeps the relay's reason");
	assert.match(html, /9 min/, "and states the remaining window in words");
	assert.match(html, /flint-v1\.1-free/, "including the per-model park");
	assert.match(html, /Egress actual/);
	assert.match(html, /warp-b/);
	assert.match(html, /parkead[ao]/, "the current IP's parked state is explicit");
});

test("S3/S4: an older relay's missing fields say sin datos and an empty ledger says nada parqueado", () => {
	const older = renderPanel({ relay: {}, warp: {}, models: [], activity: [] });
	assert.match(older, /Salidas/);
	assert.match(older, /Parqueadas/);
	assert.match(older, /Egress actual/);
	assert.ok((older.match(/sin datos/g) ?? []).length >= 3, "missing fields are reported as missing, not as zero");

	const emptyParked = renderPanel({ ...state(), exits: [], parked: [], egress: { local: { key: "local", parkedForMs: 0, parkedByModel: [] }, now: { kind: "local", parked: false, parkedForMs: 0 } } });
	assert.match(emptyParked, /nada parqueado/);
});

test("S3/S4: the new views escape every value that came from the relay or ledger", () => {
	const hostile = renderPanel({
		...state(),
		exits: [
			{
				id: '"><img src=x onerror=alert(1)>',
				state: "<b>healthy</b>",
				ip: "<script>alert(2)</script>",
				usable: true,
				parkedForMs: 0,
				parkedByModel: [],
			},
		],
		parked: [
			{
				egress: "<script>alert(3)</script>",
				exitId: "<i>x</i>",
				reason: '"><svg onload=alert(4)>',
				hits: 1,
				parkedUntil: Date.now() + 1000,
				remainingMs: 1000,
				models: [{ model: "<script>alert(5)</script>", untilMs: Date.now() + 1000, remainingMs: 1000 }],
			},
		],
		egress: {
			local: { key: "local", parkedForMs: 0, parkedByModel: [] },
			now: { kind: "warp", exitId: "<script>alert(6)</script>", ip: "<img src=y>", parked: true, parkedForMs: 1000 },
		},
	});
	assert.doesNotMatch(hostile, /<img src=x/);
	assert.doesNotMatch(hostile, /<script>alert\([2-6]\)<\/script>/);
	assert.doesNotMatch(hostile, /<svg onload/);
	assert.match(hostile, /&lt;script&gt;alert\(3\)&lt;\/script&gt;/, "hostile ledger text is shown as text");
});

test("the panel renders the local egress IP escaped with its checked age", () => {
	const checked = Date.now() - 60_000;
	const html = renderPanel({
		...state(),
		egress: {
			local: { key: "local", parkedForMs: 0, parkedByModel: [] },
			now: { kind: "local", ip: "203.0.113.20", ipCheckedAt: checked, parked: false, parkedForMs: 0 },
		},
	});
	assert.match(html, /local \(203\.0\.113\.20\)/);
	assert.match(html, /IP comprobada/);
	assert.match(html, /hace 1 min/);
	const hostile = renderPanel({
		...state(),
		egress: {
			local: { key: "local", parkedForMs: 0, parkedByModel: [] },
			now: { kind: "local", ip: "<img src=x>", ipCheckedAt: checked, parked: false, parkedForMs: 0 },
		},
	});
	assert.doesNotMatch(hostile, /<img src=x>/);
});

test("the panel has no telemetry wording and shows the real local IP even when active egress is warp", () => {
	const checked = Date.now() - 120_000;
	const html = renderPanel({
		...state(),
		egress: {
			local: { key: "local", ip: "198.51.100.42", ipCheckedAt: checked, parkedForMs: 300_000, parkedByModel: [] },
			now: { kind: "warp", exitId: "warp-a", ip: "2a09:bac5:3057:aa::11:1eb", parked: false, parkedForMs: 0 },
		},
	});
	assert.doesNotMatch(html, /telemetr[ií]a/i, "panel header must not claim telemetry");
	assert.match(html, /estado en vivo/);
	assert.match(html, /IP local/);
	assert.match(html, /198\.51\.100\.42/);
	assert.match(html, /estado local/);
	assert.match(html, /parkeada 5 min/);
	assert.match(html, /IP local comprobada/);
	assert.match(html, /hace 2 min/);
	const hostile = renderPanel({
		...state(),
		egress: {
			local: { key: "local", ip: "<img src=y>", ipCheckedAt: checked, parkedForMs: 0, parkedByModel: [] },
			now: { kind: "warp", exitId: "warp-a", ip: "2a09:bac5:3057:aa::11:1eb", parked: false, parkedForMs: 0 },
		},
	});
	assert.doesNotMatch(hostile, /<img src=y>/);
});

test("S2: the tuning controls are visible inputs with clear labels, styled like the console", () => {
	const html = renderPanel({
		...state(),
		settings: { warpMode: "auto", warpExitMode: "default", warpMaxExits: 2, warpPoolSize: 4, warpPoolSizeSource: "proxy", wireMode: "v2" },
	});
	assert.match(html, /input\[type=number\]\{/, "the number inputs have the console's own style, not the browser default");
	assert.match(html, /Cuántas salidas usa el relay/);
	assert.match(html, /Tamaño del pool del proxy WARP/);
	assert.match(html, /id="max-exits"[^>]*value="2"/, "the applied cap is the field's value");
	assert.match(html, /id="pool-size"[^>]*value="4"/, "the pool size the proxy reports is the field's value");
	assert.match(html, /publicado por el proxy/, "and the panel says where that number came from");
});

test("S1: the console shows it is alive while refreshing", () => {
	const html = renderPanel(state());
	assert.match(html, /id="live"/, "a live indicator sits in the instrument bar");
	assert.match(html, /@keyframes beat/, "and it beats on every refresh");
	assert.match(html, /@keyframes flash/, "changed values flash when they move");
	assert.match(html, /classList\.add\("tick"\)/, "the refresh marks the values that changed");
});

test("S7: the update notice reads directory slots as well as the legacy file slots", () => {
	assert.equal(availableRelayVersion({ relayScript: "relays/relay-0.9.9.mjs" }), "0.9.9", "legacy file slot");
	assert.equal(availableRelayVersion({ relayScript: "relays/relay-0.9.9/relay.mjs" }), "0.9.9", "directory slot");
	assert.equal(availableRelayVersion({ relayScript: "relays/relay-0.9.9/core/relay.mjs" }), undefined, "a nested core file is not the entry point");
	assert.equal(availableRelayVersion({}), undefined, "an empty pointer names nothing");
});

test("the console design carries the mockup's affordances without external assets", () => {
	const html = renderPanel(state());
	assert.match(html, /<header class="bar"/, "the instrument bar is a header");
	assert.match(html, /id="toasts"/, "results surface as toasts and in the announcer");
	assert.match(html, /id="sync"/, "the reader can ask for the state on demand");
	assert.match(html, /id="model-search"/, "the catalogue can be searched");
	assert.match(html, /data-filter="free"/, "and filtered to free models");
	assert.match(html, /id="copy-log"/, "the activity log can be copied");
	assert.match(html, /role="log"/, "the log keeps its role");
	assert.doesNotMatch(html, /<link\b/, "still no stylesheet fetch");
});

test("the panel's inline script parses: a broken script leaves every control dead", () => {
	const html = renderPanel(state());
	const match = html.match(/<script>([\s\S]*)<\/script>/);
	assert.ok(match, "the panel carries its inline script");
	assert.doesNotThrow(() => new Function(match[1]), "the script the browser receives has no syntax error");
});

test("the watchdog toggle posts the switch and refuses an invalid interval", async () => {
	let written = null;
	const deps = {
		loadState: async () => state(),
		setWatchdog: async (payload) => {
			written = payload;
			return { ok: true, title: "Watchdog", lines: [] };
		},
		recycle: async () => ({ ok: true }),
	};
	const on = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/watchdog`, body: { enabled: true } }, deps);
	assert.equal(on.status, 200);
	assert.deepEqual(written, { enabled: true });

	const bad = await handlePanel(
		{ method: "POST", pathname: `${PANEL_PATH}/watchdog`, body: { intervalSeconds: 0 } },
		deps,
	);
	assert.equal(bad.status, 400);
	assert.match(bad.body, /intervalo/i);
	assert.deepEqual(written, { enabled: true }, "a refused interval never reaches the writer");

	const empty = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/watchdog`, body: {} }, deps);
	assert.equal(empty.status, 400);
});

test("the panel renders the watchdog toggle and its live state", () => {
	const html = renderPanel({
		...state(),
		watchdog: {
			enabled: true,
			intervalSeconds: 30,
			model: "m1",
			probes: 4,
			parks: 1,
			lastTickAt: 1700000000000,
			exits: { "warp-a": { status: 429, parked: true } },
		},
	});
	assert.match(html, /id="watchdog-toggle"[^>]*aria-pressed="true"/);
	assert.match(html, /Activo · sondeo cada 30 s · modelo m1/);
	assert.match(html, /4 sondas · 1 parqueos/);
	assert.match(html, /warp-a/);
	assert.match(html, /parqueada/);
});

test("the warp-pool form posts the three replacement knobs and refuses out-of-range values", async () => {
	let written = null;
	const deps = {
		loadState: async () => state(),
		setWarpPool: async (payload) => {
			written = payload;
			return { ok: true, title: "Reemplazo actualizado", lines: [] };
		},
		recycle: async () => ({ ok: true }),
	};
	const ok = await handlePanel(
		{
			method: "POST",
			pathname: `${PANEL_PATH}/warp-pool`,
			body: { minParkSecondsToReplace: 900, minUsableExits: 2, maxReplacesPerTick: 1 },
		},
		deps,
	);
	assert.equal(ok.status, 200);
	assert.deepEqual(written, { minParkSecondsToReplace: 900, minUsableExits: 2, maxReplacesPerTick: 1 });

	const bad = await handlePanel(
		{ method: "POST", pathname: `${PANEL_PATH}/warp-pool`, body: { minParkSecondsToReplace: -5 } },
		deps,
	);
	assert.equal(bad.status, 400);
	assert.deepEqual(written, { minParkSecondsToReplace: 900, minUsableExits: 2, maxReplacesPerTick: 1 });

	const empty = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/warp-pool`, body: {} }, deps);
	assert.equal(empty.status, 400);

	const unwired = await handlePanel(
		{ method: "POST", pathname: `${PANEL_PATH}/warp-pool`, body: { minUsableExits: 1 } },
		{ loadState: async () => state() },
	);
	assert.equal(unwired.status, 503);

	const html = renderPanel({
		...state(),
		settings: {
			...(state().settings ?? {}),
			warpPool: { minParkSecondsToReplace: 600, minUsableExits: 1, maxReplacesPerTick: 2 },
		},
	});
	assert.match(html, /id="pool-min-park"[^>]*value="600"/);
	assert.match(html, /id="apply-warp-pool"/);
});

test("T2 S2: the console adapts to narrow screens and exposes an accessible structure", () => {
	const html = renderPanel({
		...state(),
		exits: [{ id: "exit-1", state: "healthy", ip: "2001:db8::1", usable: true, parkedForMs: 0, parkedByModel: [] }],
		watchdog: {
			enabled: true,
			intervalSeconds: 60,
			model: "flint-v1.1-free",
			probes: 2,
			parks: 0,
			lastTickAt: 1700000000000,
			exits: { "exit-1": { status: "ok", parked: false } },
		},
		settings: {
			warpMaxExits: 3,
			warpPoolSize: 4,
			warpPoolSizeSource: "proxy",
			warpPool: { minParkSecondsToReplace: 600, minUsableExits: 1, maxReplacesPerTick: 2 },
		},
	});
	assert.match(html, /<a class="skip" href="#main">Saltar al contenido<\/a>/);
	assert.match(html, /<main id="main" tabindex="-1">/);
	assert.doesNotMatch(html, /<header class="bar" role="group"/);
	assert.match(html, /@media\(max-width:900px\)/);
	assert.match(html, /@media\(max-width:700px\)/);
	assert.match(html, /@media\(max-width:380px\)/);
	assert.match(html, /min-height:44px/);
	assert.match(html, /--dim:#95a3b8/);
	assert.doesNotMatch(html, /--dim:#64748b/);
	assert.match(html, /id="gauge-local-track" role="progressbar"[^>]*aria-valuenow="100"/);
	assert.match(html, /id="gauge-warp-track" role="progressbar"[^>]*aria-labelledby="gauge-warp-label"/);
	assert.doesNotMatch(html, /<label for="watchdog-toggle"/);
	assert.match(html, /id="watchdog-toggle"[^>]*aria-describedby="watchdog-line watchdog-stats"/);
	assert.match(html, /id="pool-min-usable"[^>]*aria-describedby="pool-min-park-hint"/);
	assert.match(html, /id="pool-max-replaces"[^>]*aria-describedby="pool-min-park-hint"/);
	assert.match(html, /id="exits-body"[^>]*role="region"[^>]*aria-label="Salidas WARP"/);
	assert.match(html, /id="exits-body"[\s\S]*?<caption class="sr-only">Salidas WARP y su estado<\/caption>/);
	assert.match(html, /id="watchdog-exits"[^>]*role="region"[^>]*aria-label="Sondeos del watchdog"/);
	assert.match(html, /<div class="table-wrap" role="region" aria-label="Catálogo de modelos" tabindex="0">/);
	assert.match(html, /<caption class="sr-only">Modelos disponibles, hosts y estado<\/caption>/);
	assert.match(html, /publicado por el proxy/);
	assert.match(html, /cambia el pool en caliente/);
});

test("the panel exposes all config controls including watchdog interval/model and wire mode", () => {
	const html = renderPanel({
		...state(),
		watchdog: { enabled: true, intervalSeconds: 30, model: "m1", probes: 0, parks: 0, exits: {} },
		settings: { warpMaxExits: 3, warpPoolSize: 4, warpPoolSizeSource: "proxy", wireMode: "v2", warpPool: { minParkSecondsToReplace: 600, minUsableExits: 1, maxReplacesPerTick: 2 } },
	});
	assert.equal((html.match(/class="panel"/g) ?? []).length, 4);
	assert.match(html, /data-section="config"/);
	assert.match(html, /id="watchdog-interval"[^>]*value="30"/);
	assert.match(html, /id="watchdog-model"[^>]*value="m1"/);
	assert.match(html, /id="apply-watchdog"/);
	assert.match(html, /id="wire-mode"/);
	assert.match(html, /<option value="v2" selected>/);
	assert.match(html, /id="apply-wire-mode"/);
	assert.match(html, /Modo actual: v2/);
});

test("the wire-mode route validates v1/v2 and passes the choice to the relay", async () => {
	let written = null;
	const deps = {
		loadState: async () => state(),
		setWireMode: async (value) => {
			written = value;
			return { ok: true, title: "Modo de hilo escrito", lines: [] };
		},
		recycle: async () => ({ ok: true }),
	};
	const bad = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/wire-mode`, body: { mode: "v9" } }, deps);
	assert.equal(bad.status, 400);
	assert.equal(written, null);
	const ok = await handlePanel({ method: "POST", pathname: `${PANEL_PATH}/wire-mode`, body: { mode: "v2" } }, deps);
	assert.equal(ok.status, 200);
	assert.equal(written, "v2");
	const missing = await handlePanel(
		{ method: "POST", pathname: `${PANEL_PATH}/wire-mode`, body: { mode: "v1" } },
		{ loadState: async () => state(), recycle: async () => ({ ok: true }) },
	);
	assert.equal(missing.status, 503);
});

test("the watchdog route accepts interval and model and refuses an interval over the ceiling", async () => {
	let written = null;
	const deps = {
		loadState: async () => state(),
		setWatchdog: async (payload) => {
			written = payload;
			return { ok: true, title: "Watchdog guardado", lines: [] };
		},
		recycle: async () => ({ ok: true }),
	};
	const ok = await handlePanel(
		{ method: "POST", pathname: `${PANEL_PATH}/watchdog`, body: { intervalSeconds: 15, model: "m1" } },
		deps,
	);
	assert.equal(ok.status, 200);
	assert.deepEqual(written, { intervalSeconds: 15, model: "m1" });
	const tooSlow = await handlePanel(
		{ method: "POST", pathname: `${PANEL_PATH}/watchdog`, body: { intervalSeconds: 999999 } },
		deps,
	);
	assert.equal(tooSlow.status, 400);
	assert.match(tooSlow.body, /86400/);
});
