// The relay's catalog as a CPAMC provider (multi-host-bridge T4, S4a).
//
// CPAMC registers providers by configuration, not by plugin, so the first job
// becomes "produce the `openai-compatibility` entry that points CPAMC at the
// shared relay". This module is pure: it turns a catalog into that entry and
// nothing else. Placing it in a file is `config.mjs`, and talking to the relay is
// `status.mjs` — the two S4 jobs never mix.
//
// The mapping is deliberate about names. `name` is the model the relay serves and
// `alias` is the id a CPAMC client asks for; making them the same means a user
// sees the real model id, and nothing is renamed behind their back.

import { API_KEY } from "../../../core/control.mjs";
import { relayBaseUrl } from "../../../core/control.mjs";

/** The provider name CPAMC shows and uses in its user agent. */
export const PROVIDER_NAME = "free-bridge";

/** The prefix a client may use to force this provider (`free-bridge/<model>`).
 *  Omitted: with one free provider in the file a prefix only gets in the way. */
const PREFIX = undefined;

/** Input modalities as CPAMC spells them, or `undefined` when the catalog says
 *  nothing usable — an absent field inherits CPAMC's own default. */
function inputModalities(entry) {
	const declared = entry?.meta?.modalities?.input;
	if (!Array.isArray(declared)) return undefined;
	const usable = declared.filter((item) => typeof item === "string" && item.length > 0);
	return usable.length > 0 ? [...new Set(usable)] : undefined;
}

/** A positive context window, or `undefined` so CPAMC keeps its own value. */
function contextLength(entry) {
	const value = entry?.meta?.limit?.context;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** One catalog entry as a CPAMC model definition. */
export function toCpamcModel(entry) {
	const model = {
		name: entry.id,
		alias: entry.id,
		"display-name": typeof entry.name === "string" && entry.name.length > 0 ? entry.name : entry.id,
	};
	const context = contextLength(entry);
	if (context !== undefined) model["max-context-length"] = context;
	const modalities = inputModalities(entry);
	if (modalities !== undefined) model["input-modalities"] = modalities;
	return model;
}

/**
 * The whole `openai-compatibility` provider entry, or `undefined` when the
 * catalog cannot justify one.
 *
 * A catalog that could not be read (`unavailable`) and a catalog with no free
 * models are both "no provider": writing an empty provider over a working one
 * would take the models away from a user whose relay merely hiccuped.
 *
 * @param {{ models?: readonly any[], unavailable?: string, skippedCount?: number }} catalog
 * @param {{ baseURL?: string, apiKey?: string }} [endpoint]
 */
export function providerBlock(catalog, endpoint = {}) {
	if (typeof catalog?.unavailable === "string") return undefined;
	const entries = Array.isArray(catalog?.models) ? catalog.models.filter((entry) => typeof entry?.id === "string") : [];
	if (entries.length === 0) return undefined;

	const block = {
		name: PROVIDER_NAME,
		disabled: false,
		...(PREFIX ? { prefix: PREFIX } : {}),
		"base-url": endpoint.baseURL ?? relayBaseUrl(),
		keys: [{ "api-key": endpoint.apiKey ?? API_KEY }],
		models: entries.map((entry) => toCpamcModel(entry)),
	};
	return block;
}
