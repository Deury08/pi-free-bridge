// What the catalog actually sends, and what the host must receive.
//
// The relay publishes a flattened entry: `input` is a list of MIME types and
// `limit` sits at the top level. Both adapters were reading a nested
// `meta.modalities.input` that does not exist, so every model arrived at opencode
// as text-only and every context window was dropped — silently, because a missing
// field looks exactly like a catalog that said nothing.
//
// These fixtures are the measured shape, copied from a live `/models` response,
// and they pin the two directions: MIME becomes the host's token, and a model the
// catalog declares text-only is never promoted.

import assert from "node:assert/strict";
import test from "node:test";

import { PROVIDER_ID, toOpencodeModel } from "../src/models.mjs";

const schema = {
	Provider: { ID: { make: (id) => id } },
	Model: {
		ID: { make: (id) => id },
		Info: {
			default: (providerID, id) => ({
				id,
				modelID: id,
				providerID,
				name: id,
				capabilities: { tools: true, input: ["text"], output: ["text"] },
				limit: { context: 200_000, output: 32_000 },
			}),
		},
	},
};

/** The entry as the relay serves it, taken from a live response. */
function served(overrides = {}) {
	return {
		id: "deepseek-v4.1-flash-free",
		name: "DeepSeek V4.1 Flash Free",
		family: "deepseek-flash-free",
		reasoning: true,
		limit: { context: 200_000, output: 32_000 },
		input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp"],
		...overrides,
	};
}

test("the relay's MIME types become the host's image token, once", () => {
	const model = toOpencodeModel(schema, served());
	assert.deepEqual(model.capabilities.input, ["text", "image"], "four MIME types are one token");
	assert.ok(!model.capabilities.input.includes("image/jpeg"), "the MIME itself is not a modality");
});

test("the context window the catalog publishes is applied", () => {
	const model = toOpencodeModel(schema, served());
	assert.equal(model.limit.context, 200_000, "a flattened limit is read, not ignored");
	assert.equal(model.limit.output, 32_000);
});

test("a text-only model is never promoted to vision", () => {
	const model = toOpencodeModel(schema, served({ id: "kimi-k2.5", input: ["text"] }));
	assert.deepEqual(model.capabilities.input, ["text"]);
});

test("a missing field stays text-only instead of guessing", () => {
	const model = toOpencodeModel(schema, served({ input: undefined }));
	assert.deepEqual(model.capabilities.input, ["text"]);
});

test("what the host cannot express is dropped, not passed through", () => {
	const model = toOpencodeModel(
		schema,
		served({ input: ["text", "image/png", "video/mp4", "audio/wav", "application/pdf", "something/odd"] }),
	);
	assert.deepEqual(model.capabilities.input, ["text", "image", "video", "audio", "pdf"], "known tokens, no unknown strings");
});

test("the nested shape still works, so an older relay is not broken", () => {
	const model = toOpencodeModel(
		schema,
		served({ input: undefined, limit: undefined, meta: { limit: { context: 131_072 }, modalities: { input: ["text", "image"] } } }),
	);
	assert.deepEqual(model.capabilities.input, ["text", "image"]);
	assert.equal(model.limit.context, 131_072);
	assert.equal(model.providerID, PROVIDER_ID, "and it is still our provider, not a re-registration");
});
