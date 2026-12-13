// Placing the relay's provider in CPAMC's `config.yaml` (multi-host-bridge T4,
// S4a).
//
// CPAMC reads one YAML file and offers no include mechanism, so registering the
// provider means editing that file. The adapter does it the only way that cannot
// quietly damage a user's configuration: it owns a named block and rewrites
// nothing outside it.
//
//   - The block is delimited by two comment markers, so "is this ours?" is
//     answered by the file itself and not by a heuristic.
//   - Everything outside the markers — comments, ordering, other providers,
//     routing and upstream settings — is copied byte for byte.
//   - Re-applying an unchanged catalog touches nothing, so a file a user is
//     watching or editing does not churn.
//   - No YAML library: the shape written here is fixed and small, and a
//     dependency in the hot path of somebody's proxy config is not worth it.
//
// The file is written through a staging sibling and a rename, so a reader never
// sees half a config.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The marker that starts the block this adapter owns. */
export const BLOCK_START = "# >>> pi-free-bridge managed block";
/** The marker that ends it. */
export const BLOCK_END = "# <<< pi-free-bridge managed block";

const SECTION = "api-keys:";
const LIST = "openai-compatibility:";

/** A YAML scalar, quoted only when it has to be to stay a string. */
function scalar(value) {
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	const text = String(value);
	return /^[A-Za-z0-9_./:-]+$/.test(text) ? `"${text}"` : JSON.stringify(text);
}

/** A YAML flow list, which is how CPAMC's own examples spell modalities. */
function flowList(values) {
	return `[${values.map((value) => scalar(value)).join(", ")}]`;
}

/**
 * The managed block for one provider, as YAML lines indented for a list item
 * under `api-keys.openai-compatibility` (four spaces).
 *
 * @param {Record<string, any>} provider the shape `providerBlock()` returns
 * @returns {string[]}
 */
export function renderBlock(provider) {
	const lines = [
		`    ${BLOCK_START} — do not edit between the markers; the adapter rewrites it`,
		`    - name: ${scalar(provider.name)}`,
		`      disabled: ${provider.disabled ? "true" : "false"}`,
	];
	if (provider.prefix) lines.push(`      prefix: ${scalar(provider.prefix)}`);
	lines.push(`      base-url: ${scalar(provider["base-url"])}`);

	lines.push("      keys:");
	for (const key of provider.keys ?? []) {
		lines.push(`        - api-key: ${scalar(key["api-key"])}`);
		if (typeof key.weight === "number") lines.push(`          weight: ${key.weight}`);
		if (key["proxy-url"]) lines.push(`          proxy-url: ${scalar(key["proxy-url"])}`);
	}

	lines.push("      models:");
	for (const model of provider.models ?? []) {
		lines.push(`        - name: ${scalar(model.name)}`);
		if (model.alias) lines.push(`          alias: ${scalar(model.alias)}`);
		if (model["display-name"]) lines.push(`          display-name: ${scalar(model["display-name"])}`);
		if (typeof model["max-context-length"] === "number") {
			lines.push(`          max-context-length: ${model["max-context-length"]}`);
		}
		if (Array.isArray(model["input-modalities"])) {
			lines.push(`          input-modalities: ${flowList(model["input-modalities"])}`);
		}
		if (Array.isArray(model["output-modalities"])) {
			lines.push(`          output-modalities: ${flowList(model["output-modalities"])}`);
		}
	}

	lines.push(`    ${BLOCK_END}`);
	return lines;
}

/** How many leading spaces a line has. A blank line answers -1 so it never ends
 *  a section: blank lines inside a YAML mapping are harmless. */
function indentOf(line) {
	if (line.trim() === "") return -1;
	let count = 0;
	while (line[count] === " ") count += 1;
	return count;
}

/**
 * Where the managed block lives, as line indexes into `lines`.
 *
 * `present` reports an existing block (start and end markers included).
 * `insertAt` is where a block belongs when there is none: the end of
 * `api-keys.openai-compatibility`, creating either section when it is absent.
 *
 * @param {string[]} lines
 */
function locate(lines) {
	const start = lines.findIndex((line) => line.includes(BLOCK_START));
	if (start !== -1) {
		let end = -1;
		for (let index = start; index < lines.length; index += 1) {
			if (lines[index].includes(BLOCK_END)) {
				end = index;
				break;
			}
		}
		// A start marker with no end marker is a file somebody edited by hand.
		// Treat the whole rest of the block as ours and finish it: leaving a
		// half-owned block behind is worse than rewriting it.
		return { present: true, start, end: end === -1 ? Math.min(start + 1, lines.length - 1) : end, complete: end !== -1 };
	}

	const apiKeys = lines.findIndex((line) => line.trimEnd() === SECTION || line === SECTION);
	if (apiKeys === -1) {
		// Append at the end of the document, separated by one blank line.
		const at = lines.length > 0 && lines[lines.length - 1].trim() === "" ? lines.length - 1 : lines.length;
		return { present: false, insertAt: at, createSection: true };
	}

	let list = -1;
	for (let index = apiKeys + 1; index < lines.length; index += 1) {
		const indent = indentOf(lines[index]);
		if (indent === 0 && lines[index].trim() !== "") break; // next top-level key
		// `openai-compatibility: []` is the same section written as an empty flow
		// list, which is how a fresh skeleton spells it. It has to become a block
		// list before an item can live in it.
		if (indent === 2 && (lines[index].trim() === LIST || lines[index].trim() === `${LIST} []`)) {
			list = index;
			break;
		}
	}
	if (list === -1) return { present: false, insertAt: apiKeys + 1, createList: true };
	if (/\[\s*\]\s*$/.test(lines[list])) return { present: false, insertAt: list, replaceListLine: true };

	// The section ends at the next line that is shallower than the list's own
	// items (indent 4 or more belongs to the section).
	let end = list + 1;
	for (let index = list + 1; index < lines.length; index += 1) {
		const indent = indentOf(lines[index]);
		if (indent === -1) continue;
		if (indent < 4) break;
		end = index + 1;
	}
	return { present: false, insertAt: end };
}

/**
 * Make sure CPAMC has a file to read at all.
 *
 * CPAMC refuses to start without one, so an install with no configuration gets a
 * minimal but valid one: a version, a port, and an empty provider list for
 * `applyProviderBlock` to fill. Existing files are never touched — "the file is
 * there" is the only answer this needs to give.
 *
 * @param {string} path
 * @param {{ port?: number }} [options]
 * @returns {{ status: "created" | "present" | "failed", path: string, reason?: string }}
 */
export function ensureConfigFile(path, options = {}) {
	if (existsSync(path)) return { status: "present", path };
	const port = typeof options.port === "number" ? options.port : 8317;
	const skeleton = [
		"# CPAMC configuration — created by pi-free-bridge",
		"config-version: 8",
		"server:",
		`  port: ${port}`,
		"api-keys:",
		"  openai-compatibility: []",
		"",
	].join("\n");
	const staging = `${path}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(staging, skeleton, "utf8");
		renameSync(staging, path);
		return { status: "created", path };
	} catch (err) {
		return { status: "failed", path, reason: err?.message ?? String(err) };
	} finally {
		rmSync(staging, { force: true });
	}
}

/**
 * Write the provider block into `path`, replacing only what this adapter owns.
 *
 * @param {string} path the `config.yaml` to edit
 * @param {Record<string, any> | undefined} provider what `providerBlock()` returned
 * @returns {{ status: "written" | "unchanged" | "skipped" | "failed", path: string, reason?: string }}
 */
export function applyProviderBlock(path, provider) {
	if (!provider || typeof provider !== "object") {
		// Nothing trustworthy to write: a template is never better than the file
		// that is already serving.
		return { status: "skipped", path, reason: "no provider to write" };
	}

	let text = "";
	if (existsSync(path)) {
		try {
			text = readFileSync(path, "utf8");
		} catch (err) {
			return { status: "failed", path, reason: err?.message ?? String(err) };
		}
	} else {
		// A fresh file still needs to be a config, not just our block.
		text = "api-keys:\n  openai-compatibility: []\n";
	}

	const block = renderBlock(provider);
	const lines = text.split("\n");
	const where = locate(lines);

	let next;
	if (where.present) {
		next = [...lines.slice(0, where.start), ...block, ...lines.slice(where.end + 1)];
	} else if (where.replaceListLine) {
		next = [...lines.slice(0, where.insertAt), `  ${LIST}`, ...block, ...lines.slice(where.insertAt + 1)];
	} else if (where.createSection) {
		next = [...lines.slice(0, where.insertAt), SECTION, `  ${LIST}`, ...block, ...lines.slice(where.insertAt)];
	} else if (where.createList) {
		next = [...lines.slice(0, where.insertAt), `  ${LIST}`, ...block, ...lines.slice(where.insertAt)];
	} else {
		next = [...lines.slice(0, where.insertAt), ...block, ...lines.slice(where.insertAt)];
	}

	const output = next.join("\n");
	if (output === text) return { status: "unchanged", path };

	const staging = `${path}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(staging, output, "utf8");
		renameSync(staging, path);
		return { status: "written", path };
	} catch (err) {
		return { status: "failed", path, reason: err?.message ?? String(err) };
	} finally {
		rmSync(staging, { force: true });
	}
}

/** Read the models currently inside the managed block, so a host can report what
 *  it has registered without parsing the whole file. */
export function registeredModels(path) {
	if (!existsSync(path)) return [];
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	const lines = text.split("\n");
	const where = locate(lines);
	if (!where.present || !where.complete) return [];
	const block = lines.slice(where.start, where.end + 1);
	const names = [];
	for (const line of block) {
		const match = /^\s+- name: "?([^"]+)"?\s*$/.exec(line);
		if (match) names.push(match[1]);
	}
	return names;
}
