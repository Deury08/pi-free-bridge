// The console can be published on its own door (S17 + L43).
//
// The rule: `RELAY_PANEL_PORT` adds a listener that answers the panel and nothing
// else, so a host outside this machine can see the console without exposing the
// bridge's traffic. Without the variable the relay is exactly what it was.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const relayPath = fileURLToPath(new URL("../relay.mjs", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "pfb-panel-door-"));
after(() => rmSync(home, { recursive: true, force: true }));

/** A port nobody is using, taken and released before the relay claims it. */
function freePort() {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.on("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});
}

/** Start a relay with every outside path pinned, and wait for its own ready line. */
async function startRelay(env) {
	const child = spawn(process.execPath, [relayPath], {
		env: {
			...process.env,
			HOME: home,
			PI_FREE_BRIDGE_STATE_DIR: join(home, "state"),
			RELAY_WARP_MODE: "off",
			RELAY_STDIN_LIFETIME: "off",
			...env,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const ready = new Promise((resolve, reject) => {
		let out = "";
		const timer = setTimeout(() => reject(new Error(`relay never listened: ${out}`)), 20_000);
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			out += chunk;
			if (out.includes("listening on")) {
				clearTimeout(timer);
				resolve();
			}
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`relay exited early (${code}): ${out}`));
		});
	});
	await ready;
	// The door opens on the same tick as the main listener, but from an await, so
	// give it a moment rather than asserting on a race.
	await new Promise((resolve) => setTimeout(resolve, 300));
	return child;
}

async function ask(port, path, method = "GET", body = undefined) {
	const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
		method,
		headers: { "content-type": "application/json" },
		body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
		signal: AbortSignal.timeout(5_000),
	});
	return { status: answer.status, body: await answer.text() };
}

test("the panel door serves the console and refuses everything else", async () => {
	const relayPort = await freePort();
	const panelPort = await freePort();
	const child = await startRelay({
		PI_FREE_BRIDGE_RELAY_PORT: String(relayPort),
		RELAY_PANEL_PORT: String(panelPort),
	});
	try {
		const page = await ask(panelPort, "/panel");
		assert.equal(page.status, 200, "the door answers the panel");
		assert.match(page.body, /class="panel"/, "and it is the console, not a stub");

		const state = await ask(panelPort, "/panel/state");
		assert.equal(state.status, 200, "the console's own data is reachable through the door");
		assert.ok(JSON.parse(state.body), "and answers JSON");

		// The whole point of a separate door: the bridge's traffic stays behind it.
		const health = await ask(panelPort, "/health");
		assert.equal(health.status, 404, "the door does not answer the relay's health");
		const chat = await ask(panelPort, "/v1/chat/completions", "POST");
		assert.equal(chat.status, 404, "and it never forwards a chat request");
		const models = await ask(panelPort, "/v1/models");
		assert.equal(models.status, 404, "nor the catalog");
	} finally {
		child.kill();
	}
});

test("the exit selection rides the same door, and an invalid value never reaches the writer", async () => {
	const relayPort = await freePort();
	const panelPort = await freePort();
	const child = await startRelay({
		PI_FREE_BRIDGE_RELAY_PORT: String(relayPort),
		RELAY_PANEL_PORT: String(panelPort),
	});
	try {
		const page = await ask(panelPort, "/panel");
		assert.match(page.body, /Reparto de salidas WARP/, "the exit selection is on the console the door serves");
		assert.match(
			page.body,
			/La distribución por salida no se muestra/,
			"and the page says the distribution is not shown",
		);

		// The validation belongs to the panel, so it holds whatever the relay wires:
		// a value outside the three is refused here, before any configuration write.
		const refused = await ask(panelPort, "/panel/exit-mode", "POST", { mode: "roundrobin" });
		assert.equal(refused.status, 400, "an unknown exit mode is a bad request, on the door too");
		const payload = JSON.parse(refused.body);
		assert.equal(payload.ok, false);
		assert.match(payload.lines.join(" "), /default, fifo, parallel/, "the refusal names the valid values");
	} finally {
		child.kill();
	}
});

test("without RELAY_PANEL_PORT no second door opens, and the panel still rides the relay", async () => {
	const relayPort = await freePort();
	const child = await startRelay({ PI_FREE_BRIDGE_RELAY_PORT: String(relayPort) });
	try {
		// The console keeps working where it always did: same relay, same port.
		const page = await ask(relayPort, "/panel");
		assert.equal(page.status, 200, "the relay still serves the console itself");

		// And nothing else appeared next to it.
		const open = await freePort();
		await assert.rejects(async () => ask(open, "/panel"), "no door was opened on a port nobody named");
	} finally {
		child.kill();
	}
});
