// The console: the bridge's own interface, served by the relay.
//
// The layout is the artboard's (`design/bridge-web/02-consola-operador.html`),
// and the tests below pin what makes it trustworthy rather than pretty: it shows
// measured values, escapes everything that came from a config file, refuses a
// mode it does not understand instead of guessing, and never reports an outcome
// the relay did not return.

import assert from "node:assert/strict";
import test from "node:test";

import { PANEL_MODES, PANEL_PATH, escapeHtml, handlePanel, humanWindow, renderPanel } from "../core/panel.mjs";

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
	assert.match(html, /<main>/, "the page has a main landmark");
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

test("escapeHtml leaves text text", () => {
	assert.equal(escapeHtml(`<b>"a"&'b'</b>`), "&lt;b&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/b&gt;");
	assert.equal(escapeHtml(undefined), "");
});
