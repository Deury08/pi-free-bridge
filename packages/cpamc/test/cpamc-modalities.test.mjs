// What the catalog actually sends, and what CPAMC must receive.
//
// The relay publishes a flattened entry: `input` lists MIME types and `limit` sits
// at the top level. The adapter was reading a nested `meta.modalities.input` that
// does not exist, so every model reached CPAMC with no modalities and no context
// window — silently, because a missing field reads exactly like a catalog that
// said nothing.
//
// These fixtures are the measured shape, taken from a live `/models` response.

import assert from "node:assert/strict";
import test from "node:test";

import { toCpamcModel } from "../src/models.mjs";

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

test("the relay's MIME types become CPAMC's modality tokens, once", () => {
	const model = toCpamcModel(served());
	assert.deepEqual(model["input-modalities"], ["text", "image"], "four MIME types are one token");
});

test("the context window the catalog publishes is applied", () => {
	const model = toCpamcModel(served());
	assert.equal(model["max-context-length"], 200_000);
});

test("a text-only model is never promoted to vision", () => {
	assert.deepEqual(toCpamcModel(served({ input: ["text"] }))["input-modalities"], ["text"]);
});

test("a catalog that says nothing keeps CPAMC's own default", () => {
	const model = toCpamcModel(served({ input: undefined }));
	assert.equal("input-modalities" in model, false, "absent stays absent, not text-only by accident");
});

test("what CPAMC cannot express is dropped, not passed through", () => {
	const model = toCpamcModel(served({ input: ["text", "image/png", "application/pdf", "something/odd"] }));
	assert.deepEqual(model["input-modalities"], ["text", "image", "pdf"]);
});

test("the nested shape still works, so an older relay is not broken", () => {
	const model = toCpamcModel(
		served({ input: undefined, limit: undefined, meta: { limit: { context: 131_072 }, modalities: { input: ["text", "image"] } } }),
	);
	assert.deepEqual(model["input-modalities"], ["text", "image"]);
	assert.equal(model["max-context-length"], 131_072);
});
