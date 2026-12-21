// Registering the relay's catalog as opencode models (multi-host-bridge T3, S4a).
//
// This module is the half of the adapter that answers "what does the platform
// show in its model picker?". It is deliberately pure: the opencode schema
// constructors (`Provider.Info.empty`, `Model.Info.default`) arrive as an
// argument, so the mapping can be exercised by plain Node without opencode, and
// there is exactly one place where a catalog entry becomes a model entry.
//
// Nothing here touches the relay, the filesystem or a process: reading the
// catalog is `control.mjs`, and the two jobs never mix (S4).

import { relay } from "./core.mjs";

const { API_KEY, RELAY_HOST, RELAY_PORT } = relay;

/** The provider id every session, config and test refers to. Stable on purpose:
 *  changing it renames what a user already selected. */
export const PROVIDER_ID = "pi-free-bridge";

/** What the model picker shows as the provider's name. */
export const PROVIDER_NAME = "Pi Free Bridge";

/** The opencode package that speaks OpenAI-compatible HTTP, which is exactly
 *  what the relay serves. The provider is not a fork: it is the built-in
 *  implementation pointed at a loopback base URL. */
export const PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible";

/** The two vocabularies differ: the relay publishes MIME types (`image/png`,
 *  `image/jpeg`) and the host speaks tokens (`image`). Passing the MIME through
 *  would leave the model text-only without saying so, which is why the four image
 *  MIME types collapse into one token and anything the host cannot express is
 *  dropped instead of forwarded as a string it will quietly ignore. */
const MIME_TOKENS = [
	[/^image\//, "image"],
	[/^audio\//, "audio"],
	[/^video\//, "video"],
	[/^application\/pdf$/, "pdf"],
];
const HOST_INPUT_TOKENS = new Set(["text", "image", "audio", "video", "pdf"]);

function inputTokens(declared) {
	const tokens = [];
	for (const item of declared) {
		if (typeof item !== "string" || item.length === 0) continue;
		const value = item.trim().toLowerCase();
		const mapped = MIME_TOKENS.find(([pattern]) => pattern.test(value));
		const token = mapped ? mapped[1] : value;
		if (!HOST_INPUT_TOKENS.has(token) || tokens.includes(token)) continue;
		tokens.push(token);
	}
	return tokens;
}

/** A model that accepts images must say so or the host will never send them. The
 *  flattened `input` is what the relay serves today; the nested shape stays
 *  readable so an older relay is not turned into a text-only catalog. */
function inputModalities(entry) {
	const declared = entry?.input ?? entry?.meta?.modalities?.input;
	const tokens = Array.isArray(declared) ? inputTokens(declared) : [];
	return tokens.length > 0 ? [...new Set(["text", ...tokens])] : ["text"];
}

/** A positive context window, or `undefined` so the schema default stands. A
 *  catalog that reports 0 or garbage must not overwrite the default with it. */
function contextWindow(entry) {
	const value = entry?.limit?.context ?? entry?.meta?.limit?.context;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * One catalog entry as an opencode model definition.
 * @param {{ Provider: { ID: { make(id: string): unknown } }, Model: {
 *   ID: { make(id: string): unknown },
 *   Info: { default(providerID: unknown, id: unknown): Record<string, unknown> },
 * } }} schema
 * @param {{ id: string, name?: string, meta?: { family?: string, limit?: { context?: number },
 *   modalities?: { input?: string[] } } }} entry
 * @returns {Record<string, unknown>}
 */
export function toOpencodeModel(schema, entry) {
	const { Model } = schema;
	const providerID = schema.Provider.ID.make(PROVIDER_ID);
	const model = Model.Info.default(providerID, Model.ID.make(entry.id));

	// The schema constructor fills limits and capabilities so a definition is
	// always complete; only what the catalog actually proves is replaced.
	model.name = typeof entry.name === "string" && entry.name.length > 0 ? entry.name : entry.id;
	model.capabilities = { ...model.capabilities, tools: true, input: inputModalities(entry), output: ["text"] };

	const context = contextWindow(entry);
	if (context !== undefined) model.limit = { ...model.limit, context };
	if (typeof entry?.meta?.family === "string" && entry.meta.family.length > 0) {
		model.family = entry.meta.family;
	}
	return model;
}

/**
 * The provider definition the host needs before any model can be listed.
 * `activation: "enabled"` matters: an inactive provider is registered but never
 * offered in a session.
 * @param {Parameters<typeof toOpencodeModel>[0]} schema
 * @param {{ baseURL: string, apiKey: string }} endpoint
 */
export function providerInfo(schema, endpoint) {
	const { Provider } = schema;
	const info = Provider.Info.empty(Provider.ID.make(PROVIDER_ID));
	return {
		...info,
		name: PROVIDER_NAME,
		activation: "enabled",
		package: PROVIDER_PACKAGE,
		settings: { baseURL: endpoint.baseURL, provider: PROVIDER_ID, apiKey: endpoint.apiKey },
	};
}

/**
 * Make the editor's registered models equal to the catalog, in one pass.
 *
 * The three outcomes are distinct on purpose and none of them throws:
 * - `unavailable` — the catalog could not be read. What is registered stays
 *   registered: a 429 is not an empty catalog, and wiping the picker over a
 *   failed read would look like "the models are gone".
 * - `empty` — the relay answered with no free models. No provider is invented
 *   for a catalog with nothing in it.
 * - `applied` — the editor now holds exactly the catalog's models.
 *
 * @param {Record<string, any>} editor the `ProviderEditor` opencode hands a transform
 * @param {{ models: readonly any[], unavailable?: string, skippedCount?: number, source?: string }} catalog
 * @param {Parameters<typeof toOpencodeModel>[0]} schema
 * @param {{ baseURL?: string, apiKey?: string }} [endpoint] the relay surface; defaults to the core's own
 */
export function applyCatalog(editor, catalog, schema, endpoint) {
	const baseURL = endpoint?.baseURL ?? `http://${RELAY_HOST}:${RELAY_PORT}/v1`;
	const apiKey = endpoint?.apiKey ?? API_KEY;

	if (typeof catalog?.unavailable === "string") {
		return { status: "unavailable", reason: catalog.unavailable };
	}
	const entries = Array.isArray(catalog?.models) ? catalog.models : [];
	if (entries.length === 0) {
		return { status: "empty", skippedCount: catalog?.skippedCount };
	}

	const definitions = entries.map((entry) => toOpencodeModel(schema, entry));
	const existing = editor.get(PROVIDER_ID);

	if (existing) {
		// Update in place: the provider keeps the identity a session may already
		// point at, and only the model set is replaced wholesale.
		editor.update(PROVIDER_ID, (provider) => {
			const info = providerInfo(schema, { baseURL, apiKey });
			provider.name = info.name;
			provider.activation = info.activation;
			provider.package = info.package;
			provider.settings = info.settings;
		});
		editor.models.set(PROVIDER_ID, definitions);
	} else {
		editor.add({
			info: providerInfo(schema, { baseURL, apiKey }),
			models: definitions,
		});
	}

	return { status: "applied", count: definitions.length, providerID: PROVIDER_ID };
}
