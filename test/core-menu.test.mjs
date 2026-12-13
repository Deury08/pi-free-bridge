// The shared menu model. Nothing here opens a socket: every action takes its
// dependency from the caller, so a host can be tested and so this module can be
// checked without a relay listening.
import assert from "node:assert/strict";
import test from "node:test";

const { ACTION_IDS, menuActions, menuAction, menuSections, runMenuAction } = await import("../core/menu.mjs");

const healthy = {
	state: "healthy",
	version: "0.7.5",
	warpMode: "auto",
	wireMode: "v1",
	warpProxy: "http://127.0.0.1:8789",
	warpRecycles: 3,
	warpTerminal429s: 0,
};

const absent = { state: "absent" };

test("every action the menu offers can actually be run", async () => {
	assert.deepEqual(menuActions().map((action) => action.id), ACTION_IDS);
	for (const action of menuActions()) {
		assert.ok(action.label, `${action.id} has a label a human can read`);
		assert.ok(action.description, `${action.id} explains itself`);
		assert.ok(["info", "action", "choice"].includes(action.kind), `${action.id} declares an affordance`);
		assert.deepEqual(menuAction(action.id), action, `${action.id} is findable by id`);
	}
	// A host that offers a list must not offer an action that answers "unknown".
	for (const id of ACTION_IDS) {
		const result = await runMenuAction(id, {
			value: "auto",
			deps: {
				status: async () => healthy,
				recycle: async () => ({ state: "recycled" }),
				config: { write: async () => true, where: async () => ({}) },
			},
		});
		assert.notEqual(result.title, "Acción desconocida", `${id} is implemented`);
	}
});

test("only the mode action needs a value, and it says which ones", () => {
	const choice = menuAction("set-warp-mode");
	assert.equal(choice.kind, "choice");
	assert.deepEqual(choice.choices.map((option) => option.value), ["off", "auto", "on"]);
	for (const action of menuActions().filter((entry) => entry.id !== "set-warp-mode")) {
		assert.equal(action.choices, undefined, `${action.id} asks for nothing`);
	}
});

test("status reads the relay and never claims a healthy bridge without one", async () => {
	const up = await runMenuAction("status", { deps: { status: async () => healthy } });
	assert.equal(up.ok, true);
	assert.match(up.lines.join("\n"), /contesta/);
	assert.match(up.lines.join("\n"), /auto/);

	const down = await runMenuAction("status", { deps: { status: async () => absent } });
	assert.equal(down.ok, false, "an absent relay is not a success");
	assert.match(down.lines.join("\n"), /no contesta/);
});

test("a recycle repeats the relay's refusal instead of inventing success", async () => {
	const refused = await runMenuAction("recycle-warp", {
		deps: { recycle: async () => ({ state: "refused", reason: "warp is off" }) },
	});
	assert.equal(refused.ok, false);
	assert.deepEqual(refused.lines, ["warp is off"], "the relay's own words");

	const unreachable = await runMenuAction("recycle-warp", {
		deps: { recycle: async () => ({ state: "unreachable" }) },
	});
	assert.equal(unreachable.ok, false);
	assert.match(unreachable.lines.join("\n"), /nada cambió/);

	const recycled = await runMenuAction("recycle-warp", {
		deps: { recycle: async () => ({ state: "recycled" }) },
	});
	assert.equal(recycled.ok, true);
});

test("an invented warp mode is rejected and nothing is written", async () => {
	let writes = 0;
	const result = await runMenuAction("set-warp-mode", {
		value: "always",
		deps: { config: { write: async () => (writes++, true) } },
	});
	assert.equal(result.ok, false);
	assert.equal(writes, 0, "an invalid value must not reach the configuration");
	assert.match(result.lines.join("\n"), /off, auto, on/, "and the answer lists what is valid");
});

test("a valid warp mode is written and reports that it applies on restart", async () => {
	const patches = [];
	const result = await runMenuAction("set-warp-mode", {
		value: "on",
		deps: { config: { write: async (patch) => (patches.push(patch), true) } },
	});
	assert.equal(result.ok, true);
	assert.deepEqual(patches, [{ warpEnabled: "on" }]);
	assert.match(result.lines.join("\n"), /cuando el relay vuelva a arrancar/);
});

test("a failed configuration write is reported as a failure", async () => {
	const result = await runMenuAction("set-warp-mode", {
		value: "off",
		deps: { config: { write: async () => false } },
	});
	assert.equal(result.ok, false);
	assert.match(result.lines.join("\n"), /no se pudo escribir/i);
});

test("a diagnosis is pasteable, and carries no credential even if one appears", async () => {
	const result = await runMenuAction("diagnose", {
		deps: {
			status: async () => ({ ...healthy, apiKey: "secret-value", detail: "authorization: Bearer abc123" }),
			config: { where: async () => ({ configPath: "/tmp/x/config.json", configExists: true, stateDir: "/tmp/x" }) },
		},
	});
	assert.equal(result.ok, true);
	const text = result.lines.join("\n");
	assert.match(text, /\/tmp\/x\/config\.json/, "it names the file it read");
	assert.match(text, /Puerto del relay/);
	assert.ok(!text.includes("secret-value"), "no secret reaches the diagnosis");
	assert.ok(!text.includes("abc123"), "and no bearer token either");
});

test("a diagnosis still works when there is no relay at all", async () => {
	const result = await runMenuAction("diagnose", {
		deps: {
			status: async () => absent,
			config: { where: async () => ({ configPath: undefined, configExists: false, stateDir: undefined }) },
		},
	});
	assert.equal(result.ok, true, "a missing relay is a finding, not a failure to diagnose");
	assert.match(result.lines.join("\n"), /no contesta/);
	assert.match(result.lines.join("\n"), /sin resolver/);
});

test("sections expose the same actions, so a sector-based host sees none missing", () => {
	const sections = menuSections();
	const fromSections = sections.flatMap((section) => section.items.map((item) => item.id));
	assert.deepEqual(fromSections, ACTION_IDS);
});

test("an unknown id is refused instead of guessed", async () => {
	const result = await runMenuAction("install-relay");
	assert.equal(result.ok, false);
	assert.equal(result.title, "Acción desconocida");
});
