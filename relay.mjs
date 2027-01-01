// pi-free-bridge relay — the only process that talks to the OpenCode free tier.
//
// Pi runs on Node, and the `/inference/v1` gate now rejects every request whose
// TLS ClientHello is not Bun's (GATE-DIAGNOSIS.md §3.1). Pi therefore points its
// provider at this local server, which makes the upstream call from Bun, injects
// the `<env>` block and the tools the gate requires, and pipes the response back
// byte-for-byte.
//
//   Pi (Node) -> http://127.0.0.1:<port>/v1/chat/completions -> relay (Bun) -> upstream
//
// The module exports its pure helpers so `test/relay.test.mjs` can run them
// under plain Node; the server only starts when this file is executed directly.
import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";

import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	BRIDGE_CONFIG_PATH,
	MAX_WARP_TUNING_VALUE,
	normalizeWarpMaxExits,
	readWarpPoolSize,
	writeBridgeConfig,
	writeWarpPoolSize,
} from "./core/relay.mjs";

// The tuning helpers and the pool config hold one definition in the core now,
// shared with the panel. The relay re-exports them so its named surface is
// unchanged for every caller and test that already imports them here.
export { MAX_WARP_TUNING_VALUE, normalizeWarpMaxExits, readWarpPoolSize, writeWarpPoolSize };

// ---------------------------------------------------------------------------
// Gate helpers (pure, exported for tests)
// ---------------------------------------------------------------------------

const ENV_BLOCK = /<env>[\s\S]*Working directory:[\s\S]*<\/env>/;

/** The block the gate parses for (GATE-DIAGNOSIS.md §3.2). */
function envBlock(cwd) {
	const directory = String(cwd ?? process.cwd()).replace(/\\/g, "/");
	return `<env>\n  Working directory: ${directory}\n  Platform: win32\n</env>`;
}

function appendEnv(content, block) {
	if (typeof content === "string") return content.length > 0 ? `${content}\n\n${block}` : block;
	// A parts array is a legal message shape. Appending one text part keeps every
	// existing part intact; the gate only needs the block somewhere in the prompt.
	if (Array.isArray(content)) return [...content, { type: "text", text: block }];
	return block;
}

/**
 * Append the gate-mandated `<env>` block to the first system/developer message.
 * Prepends a system message when there is none. Returns a new array and never
 * mutates the input, except that an already-conforming prompt is returned as-is.
 */
export function ensureEnvBlock(messages, cwd) {
	const list = Array.isArray(messages) ? messages : [];
	const block = envBlock(cwd);

	const index = list.findIndex(
		(message) => message && (message.role === "system" || message.role === "developer"),
	);
	if (index === -1) return [{ role: "system", content: block }, ...list];

	const target = list[index];
	if (typeof target.content === "string" && ENV_BLOCK.test(target.content)) return list;

	const next = list.slice();
	next[index] = { ...target, content: appendEnv(target.content, block) };
	return next;
}

function gateToolDeclarations() {
	return ["read"].map((name) => ({
		type: "function",
		function: {
			name,
			description: `${name} (injected by pi-free-bridge for the OpenCode free-tier gate)`,
			parameters: { type: "object", properties: {} },
		},
	}));
}

function toolName(tool) {
	if (!tool || typeof tool !== "object") return undefined;
	const nested = tool.function;
	if (nested && typeof nested === "object" && typeof nested.name === "string") return nested.name;
	if (typeof tool.name === "string") return tool.name;
	return undefined;
}

/**
 * Make the wire body carry the one gate tool name. A missing or empty `tools`
 * array is replaced with a minimal `read` declaration and pinned to
 * `tool_choice: "none"`; a partial set is completed with `read` only, preserving
 * the caller's `tool_choice`.
 *
 * The gate inspects exactly one name. Measured 2026-11-18 against the live gate:
 * `[read]` is accepted; `[bash]`, `[grep, find, ls]`, `[]` and an absent array are
 * refused with `429 FreeUsageLimitError`, which reads like spent quota but is a
 * contract refusal. `bash` is not inspected, so injecting it only hands a
 * restricted agent a callable tool it does not own.
 */
export function ensureGateTools(body) {
	const next = { ...(body && typeof body === "object" ? body : {}) };
	const tools = next.tools;

	if (!Array.isArray(tools) || tools.length === 0) {
		next.tools = gateToolDeclarations();
		next.tool_choice = "none";
		return next;
	}

	const present = new Set(tools.map(toolName).filter((name) => typeof name === "string"));
	const missing = ["read"].filter((name) => !present.has(name));
	if (missing.length === 0) return next;

	next.tools = [...tools, ...gateToolDeclarations().filter((tool) => missing.includes(tool.function.name))];
	return next;
}

/**
 * Map a local pathname onto the upstream surface. A leading `/v1` is dropped
 * when the base already ends with it, so `/v1/chat/completions` does not become
 * `/v1/v1/chat/completions`; every other path is preserved.
 */
export function toUpstreamUrl(upstreamBase, pathname) {
	const base = String(upstreamBase ?? "").replace(/\/+$/, "");
	let rest = String(pathname ?? "");
	if (!rest.startsWith("/")) rest = `/${rest}`;
	if (/\/v1$/.test(base)) rest = rest.replace(/^\/v1(?=\/|$)/, "");
	if (rest === "" || rest === "/") return base;
	return `${base}${rest}`;
}

// ---------------------------------------------------------------------------
// Session harvest (S31, S32)
// ---------------------------------------------------------------------------
//
// The package ships no session id. The gate only trusts ids the official
// OpenCode client created, so one is harvested from the local store: newest
// session row first, newest `storage/session_diff/ses_*.json` second.
// `bun:sqlite` is imported dynamically so importing this module under plain
// Node (the helper tests) never touches it.

const SESSION_ID = /^ses_/;

/**
 * The session table by OpenCode generation: v1 created `session`, v2 creates
 * `session_v2`. Ordered oldest-schema-first so a v1 store keeps its original
 * path and a v2 store simply skips the absent table.
 */
export const SESSION_TABLES = ["session", "session_v2"];

/**
 * Newest `ses_` id from the first candidate table that yields one. An absent
 * or unreadable table is skipped rather than fatal, and an empty (or all
 * foreign-id) table does not shadow the next candidate. Takes a `runSql`
 * callback instead of a db so it stays independent of the driver API: Bun's
 * `bun:sqlite` exposes `query(sql).all()`, Node's `node:sqlite` only exposes
 * `prepare(sql).all()`.
 */
export function harvestNewestSessionId(runSql, tables = SESSION_TABLES) {
	for (const table of tables) {
		let rows;
		try {
			rows = runSql(`select id from ${table} order by time_created desc limit 5`);
		} catch {
			// Table absent from this schema, or unreadable: try the next candidate.
			continue;
		}
		for (const row of rows) {
			const id = row && typeof row.id === "string" ? row.id : undefined;
			if (id && SESSION_ID.test(id)) return id;
		}
	}
	return undefined;
}

/** The home the paths below are built on. An explicit HOME wins over the
 *  platform answer: Bun ignores HOME in `os.homedir()`, and a run that named a
 *  home on purpose must not be quietly redirected to the real one. This file is
 *  shipped alone, so the resolver lives here instead of importing core/. */
function homeDir() {
	const named = String(process.env.HOME ?? "").trim();
	if (named) return named;
	const profile = String(process.env.USERPROFILE ?? "").trim();
	if (profile) return profile;
	return homedir();
}

/** `~/.local/share/opencode`, the store the official client writes. */
function openCodeShareDir() {
	return join(homeDir(), ".local", "share", "opencode");
}

/** OpenCode's state root. It branches on nothing: the XDG layout is used on
 *  every platform, so `~/.local/state` applies on Windows too
 *  (`packages/util/src/global-roots.ts`). `XDG_STATE_HOME` still wins. */
function openCodeStateDir() {
	return join(process.env.XDG_STATE_HOME || join(homeDir(), ".local", "state"), "opencode");
}

/** The local server's registration file. Only `--service` mode writes it, and
 *  OpenCode's own client calls it "the complete discovery contract": a
 *  foreground `opencode serve` scans ports from 4096, so probing is not viable. */
export function openCodeServicePath() {
	return join(openCodeStateDir(), "service.json");
}

/** Pure: the parts of the registration file we act on, or `undefined` when it is
 *  unusable. Loopback only: a registration pointing anywhere else is foreign and
 *  must never receive the credential. */
export function parseServiceRegistration(raw) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const url = typeof parsed.url === "string" ? parsed.url.trim() : "";
	const password = typeof parsed.password === "string" ? parsed.password : "";
	if (!url || !password) return undefined;

	let host;
	try {
		host = new URL(url).hostname;
	} catch {
		return undefined;
	}
	if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
		return undefined;
	}
	return { url: url.replace(/\/+$/, ""), password };
}

/** Pure: the Basic credential the local server requires. The username is fixed
 *  to `opencode` (`packages/server/src/auth.ts`). */
export function basicAuthFor(password) {
	return `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
}

/** Ask the local OpenCode server to create a session and return its id.
 *
 *  The gate validates session ids against OpenCode's registry: a fabricated
 *  `ses_` id is rejected even when its shape is right, while a server-issued one
 *  is accepted although it has never served a request (measured 2026-11-12,
 *  5/5). Asking the server replaces scraping `opencode.db`, so the bridge stops
 *  depending on a table name OpenCode renames between major versions.
 *
 *  Best-effort by construction: an absent or stale registration, a refused port,
 *  a foreign listener or a body that is not ours all return `undefined`, and the
 *  caller falls through to the store harvest. The relay never spawns the daemon
 *  — lifecycle belongs to the operator. */
export async function mintSessionFromService({
	servicePath = openCodeServicePath(),
	timeoutMs = 2000,
} = {}) {
	let raw;
	try {
		raw = readFileSync(servicePath, "utf8");
	} catch {
		return undefined;
	}
	const registration = parseServiceRegistration(raw);
	if (!registration) return undefined;

	try {
		const response = await fetch(`${registration.url}/api/session`, {
			method: "POST",
			headers: {
				authorization: basicAuthFor(registration.password),
				"content-type": "application/json",
			},
			body: "{}",
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) return undefined;
		const body = await response.json();
		const id = body && body.data && typeof body.data.id === "string" ? body.data.id : undefined;
		return id && SESSION_ID.test(id) ? id : undefined;
	} catch {
		// Absent daemon, refused port, foreign listener, or a non-JSON body.
		return undefined;
	}
}

async function readSessionFromDb(shareDir) {
	const dbPath = join(shareDir, "opencode.db");
	if (!existsSync(dbPath)) return undefined;

	try {
		const { Database } = await import("bun:sqlite");
		const db = new Database(dbPath, { readonly: true });
		try {
			const id = harvestNewestSessionId((sql) => db.query(sql).all());
			if (id) return id;
		} finally {
			db.close();
		}
	} catch {
		// Missing table/column, permissions, or a non-Bun runtime: fall through.
	}
	return undefined;
}

function readSessionFromDiff(shareDir) {
	const diffDir = join(shareDir, "storage", "session_diff");
	let entries;
	try {
		entries = readdirSync(diffDir);
	} catch {
		return undefined;
	}

	let newest;
	for (const name of entries) {
		if (!name.startsWith("ses_") || !name.endsWith(".json")) continue;
		const id = name.slice(0, -".json".length);
		if (!SESSION_ID.test(id)) continue;

		let mtimeMs;
		try {
			const stats = statSync(join(diffDir, name));
			if (!stats.isFile()) continue;
			mtimeMs = stats.mtimeMs;
		} catch {
			continue;
		}
		if (!newest || mtimeMs > newest.mtimeMs) newest = { id, mtimeMs };
	}
	return newest?.id;
}

/**
 * Harvest a session id from an OpenCode store rooted at `shareDir`. Returns
 * `{ sessionId, source }` or `undefined`; every source failure is silent.
 */
export async function resolveSessionFromStore({ shareDir = openCodeShareDir() } = {}) {
	const fromDb = await readSessionFromDb(shareDir);
	if (fromDb) return { sessionId: fromDb, source: "opencode.db" };

	const fromDiff = readSessionFromDiff(shareDir);
	if (fromDiff) return { sessionId: fromDiff, source: "session-diff" };

	return undefined;
}

/** Verde (bun-upgrades S2): precedence is user override, then the
 *  Pi-harvested id, then the local server, then the relay's local store.
 *  Exported for tests; takes the store root and the minter as arguments so
 *  tests can inject a temp store and a fake server. */
// ---------------------------------------------------------------------------
// Generating the session id (gate-decode S8)
// ---------------------------------------------------------------------------
//
// OpenCode builds its session ids in `packages/schema/src/identifier.ts`:
//
//     current = BigInt(timestamp) * 0x1000n + BigInt(counter)
//     value   = descending ? ~current : current
//     id      = "ses_" + sixHexBytes(value) + fourteenBase62(random)
//
// Reproduced against eight real ids read from `session_v2`: all eight matched
// once the timestamp was allowed to sit up to 12 ms before `time_created`, which
// is just the row being inserted after the id is made. So the generator is the
// source of truth, and every other source — `service.json`, the local API, the
// SQLite scrape — was an approximation of it. This needs no daemon, no store, no
// running OpenCode and no binary to ship.
//
// It also corrects an earlier reading of the measurements: `ses_` plus 26 base62
// characters is NOT sufficient, because the first twelve must be hex. The
// negative probes used non-hex characters (`ses_ZZZZ…`), so they failed as
// malformed rather than as unregistered.
const SESSION_ID_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastSessionIdMs = 0;
let sessionIdCounter = 0;

/** Reproduces OpenCode's own session id byte for byte.
 *
 *  The counter disambiguates ids minted inside the same millisecond, exactly as
 *  the original does, so a burst never collides. `random` is injectable so a
 *  test can pin the suffix while keeping the encoded prefix observable. */
export function generateSessionId(
	timestamp = Date.now(),
	random = (bytes) => crypto.getRandomValues(bytes),
) {
	if (timestamp !== lastSessionIdMs) {
		lastSessionIdMs = timestamp;
		sessionIdCounter = 0;
	}
	sessionIdCounter++;
	const current = BigInt(timestamp) * 0x1000n + BigInt(sessionIdCounter);
	const value = ~current;
	let out = "";
	for (let index = 0; index < 6; index++) {
		out += Number((value >> BigInt(40 - 8 * index)) & 0xffn)
			.toString(16)
			.padStart(2, "0");
	}
	for (const byte of random(new Uint8Array(14))) out += SESSION_ID_ALPHABET[byte % 62];
	return "ses_" + out;
}

export async function resolveRelaySession({
	shareDir,
	mintSession = mintSessionFromService,
} = {}) {
	// Precedence (bun-upgrades S2): user override, then the id the extension
	// harvested on Pi's machine (works when OpenCode lives elsewhere), then the
	// relay's own local store (same machine as OpenCode).
	const override = process.env.RELAY_SESSION?.trim();
	if (override) {
		const declared = process.env.RELAY_SESSION_SOURCE;
		return { sessionId: override, source: declared === "config" ? "config" : "env" };
	}
	// The id the Pi extension harvested on its own machine (open-code store not
	// necessarily local). It wins over a relay-local harvest but never over a
	// user override, and it is reported with its own source for the doctor.
	const fromPi = process.env.RELAY_SESSION_PI?.trim();
	if (fromPi && /^ses_/.test(fromPi)) {
		return { sessionId: fromPi, source: "pi-harvest" };
	}
	// Gate-decode S4: ask the server before scraping the store. Its id is
	// registry-backed, so it survives even a store the bridge cannot read, and it
	// never depends on a table name OpenCode renames. A missing daemon here is not
	// an error: the store harvest below is the fallback, unchanged.
	const minted = await mintSession();
	if (minted && SESSION_ID.test(minted)) {
		return { sessionId: minted, source: "service" };
	}
	// Gate-decode S8: nothing to harvest, so generate. The id is the one OpenCode
	// itself would have written, which means a machine that has never installed
	// OpenCode now starts the relay instead of failing with advice to run it.
	const fromStore = await resolveSessionFromStore(shareDir ? { shareDir } : {});
	if (fromStore?.sessionId) return fromStore;
	return { sessionId: generateSessionId(), source: "generated" };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const SERVICE = "pi-free-bridge-relay";

/** The relay's own version, so a relay nobody installed can still be identified.
 *
 *  One source of truth: `package.json` when running from source, and the value
 *  the release build bakes in (`bun build --compile --define
 *  BUILD_VERSION='"x.y.z"'`, measured to survive compilation). Without this a
 *  `bun relay.mjs` from an old checkout is indistinguishable from a current
 *  one, and the extension can only report a bare 404 from a route it lacks. */
export const RELAY_VERSION = (() => {
	if (typeof BUILD_VERSION !== "undefined") return String(BUILD_VERSION);
	try {
		// `import.meta.dir` is Bun's; Node has no such field, and the test suite runs
		// this file under plain Node, where the fallback path is the one that works.
		const dir = typeof import.meta.dir === "string" ? import.meta.dir : fileURLToPath(new URL(".", import.meta.url));
		const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		return typeof pkg.version === "string" && pkg.version ? pkg.version : "unknown";
	} catch {
		return "unknown";
	}
})();
const DEFAULT_PORT = 8788;
const DEFAULT_UPSTREAM = "https://opencode.ai/inference/v1";
const DEFAULT_USER_AGENT = "opencode/1.19.3 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14";

function sendJson(res, status, payload, headers = {}) {
	if (res.headersSent) {
		res.end();
		return;
	}
	res.writeHead(status, { ...headers, "content-type": "application/json" });
	res.end(JSON.stringify(payload));
}

// Fixed cap on incoming bytes, before JSON parsing or any upstream work.
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;

class RequestBodyTooLargeError extends Error {
	constructor() {
		super(`request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes`);
	}
}

async function readBody(req) {
	const chunks = [];
	let size = 0;
	// Early iterator exit must not destroy the request before its 413 reply:
	// Bun otherwise closes the response with an empty 200 during cleanup.
	const source = typeof req.iterator === "function" ? req.iterator({ destroyOnReturn: false }) : req;
	for await (const chunk of source) {
		const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		size += buffer.length;
		if (size > MAX_REQUEST_BODY_BYTES) throw new RequestBodyTooLargeError();
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------------------
// Egress selection (bun-upgrades S5): off | auto | on
// ---------------------------------------------------------------------------
//
//   off   — every request goes direct (unchanged behavior).
//   auto  — direct first; a rate limit (429) received before the first
//           downstream byte retries through WARP. When a request only succeeds
//           through WARP, the relay prefers WARP from then on (with local as
//           the backoff so a dead WARP cannot brick the bridge).
//   on    — every request goes through WARP.
//
// Failover NEVER happens after the first downstream byte: an SSE stream cannot
// be replayed, a mid-stream retry corrupts it. `warp-minimal` listens on
// 127.0.0.1:8789 (upstream env RELAY_WARP_PROXY).

const WARP_PROXY_DEFAULT = "http://127.0.0.1:8789";
/** warp-minimal's health path when the shared config does not name one. The
 *  configured value arrives as `RELAY_WARP_HEALTH_PATH` (S14), so `/health`
 *  only exists here as the last resort, never as a second source of truth. */
const WARP_HEALTH_PATH_DEFAULT = "/health";

/** Allowed modes, exported for validation in the extension config too. */
export const WARP_MODES = ["off", "auto", "on"];

function normalizeWarpMode(value) {
	const mode = String(value ?? "").trim().toLowerCase();
	return WARP_MODES.includes(mode) ? mode : undefined;
}

// ---------------------------------------------------------------------------
// Exit selection modes (exit-selection-modes S1-S2): which WARP exit is named
// ---------------------------------------------------------------------------
//
//   default  — the rule that already shipped: the first eligible exit with no
//              park over it, freshest `observed_at` first. What an ABSENT key
//              means, on purpose: an operator who changes nothing gets
//              byte-identical routing.
//   fifo     — the pool's own order, exhausted: the first exit serves until it is
//              no longer usable (a park, a state, a stale trace), then the next.
//
// The mode changes WHICH exit is named and nothing else: parking, failover and
// local/warp routing are untouched, and the proxy learns no modes (S1, S5).
//
// The store is the key `warpExitMode` in the bridge config JSON — the one file
// the relay already re-reads per request (`refreshWarpMode`) — so this is a
// hot-reloadable field, not a second store. There is deliberately NO environment
// variable: the four surfaces write one value and the relay reads that same one,
// and an absolute env override would be a second truth.

/** The modes, exported for validation in the extension config too. */
export const WARP_EXIT_MODES = ["default", "fifo", "parallel"];
/** Today's rule, named, so "nothing configured" is a mode and not a branch. */
export const DEFAULT_WARP_EXIT_MODE = "default";

/** Pure: the mode an operator spelled, or `undefined` when it is not a mode. */
export function normalizeWarpExitMode(value) {
	const mode = String(value ?? "").trim().toLowerCase();
	return WARP_EXIT_MODES.includes(mode) ? mode : undefined;
}

/** Pure: the egress order for one request. A parked local egress is
 *  deprioritised, not excluded: a rejected request costs no quota (S4), so
 *  local stays in the chain as the last resort when WARP is down. Excluding it
 *  would turn a burnt local IP into a hard 502 for the rest of the window. */
export function egressOrder(mode, warpPreferred, localParked = false) {
	if (mode === "on") return ["warp"];
	if (mode === "auto") return warpPreferred || localParked ? ["warp", "local"] : ["local", "warp"];
	return ["local"];
}

/** The margin added on top of `retry-after`. The reset lands on a whole second
 *  and the gate's clock is not ours, so the last second of the window is not
 *  worth gambling a request on. */
export const PARK_MARGIN_MS = 10_000;

/** The one date shape RFC 9110 names for `retry-after`. Kept narrow on purpose:
 *  `Date.parse` alone also accepts shapes this relay has no business interpreting. */
const HTTP_DATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** Pure: a `retry-after` header value as milliseconds from now, or undefined
 *  when the value carries no deadline. RFC 9110 allows exactly two shapes and
 *  both of them reach this relay:
 *
 *  - delay-seconds (`"77986"`), always read as seconds and never handed to
 *    `Date.parse`, which reads `"900"` as 1970 and would park an egress for
 *    fifty-six years.
 *  - HTTP-date (`"Wed, 21 Oct 2026 07:28:00 GMT"`), turned into a duration from
 *    `now` and floored at 0, so a deadline that already passed reads as
 *    "released now" instead of a negative park.
 *
 *  `"0"` is a real answer — the window is over — and must never be dropped as
 *  falsy. Every other shape parks nothing: guessing the reset is the exact bug
 *  this replaces (S16). */
export function parseRetryAfterMs(value, now = Date.now()) {
	const raw = String(value ?? "").trim();
	if (!raw) return undefined;
	if (/^\d+$/.test(raw)) {
		const seconds = Number.parseInt(raw, 10);
		return Number.isSafeInteger(seconds) ? seconds * 1000 : undefined;
	}
	// One narrow date shape on purpose: the IMF-fixdate RFC 9110 names. Accepting
	// whatever `Date.parse` tolerates would let `"later"` or `"3600s"` through as
	// some other day of some other year.
	if (!HTTP_DATE.test(raw)) return undefined;
	const deadline = Date.parse(raw);
	return Number.isFinite(deadline) ? Math.max(0, deadline - now) : undefined;
}

/** Pure: how long the local egress stays parked, derived from its own 429.
 *  A missing or unreadable `retry-after` parks nothing: guessing the reset is
 *  the exact bug this replaces (S16). Both legal shapes are read by
 *  `parseRetryAfterMs`, so a date-form header parks for its real window instead
 *  of silently failing the old integer test. */
export function parkDurationMs(retryAfter, now = Date.now()) {
	const duration = parseRetryAfterMs(retryAfter, now);
	if (duration === undefined) return undefined;
	return duration + PARK_MARGIN_MS;
}

/** Pure: the next warp preference after one request.
 *  `used` names the egress that produced the final response, `status` is that
 *  response's own HTTP status: only a success may elevate warp. Taking the
 *  status rather than a boolean keeps the call site from hardcoding "ok",
 *  which is exactly how a delivered 429 used to pin warp as preferred. */
export function updateWarpPreference(mode, used, status) {
	if (mode !== "auto") return false;
	if (!(typeof status === "number" && status < 400)) return false;
	return used === "warp";
}

// ---------------------------------------------------------------------------
// S7 (warp-minimal WireGuard migration): network-error fallback for mode "on"
// ---------------------------------------------------------------------------
//
// When warpMode is "on" every request goes through WARP. If WARP fails with a
// network/socket error (not an HTTP 429/403 quota error) the relay falls back
// to the local egress so the client does not get a 502. Failover never happens
// after the first downstream byte: this only applies while the fetch itself
// rejects (nothing has been delivered to the client yet).

const NETWORK_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ECONNABORTED",
	"ENETUNREACH",
	"ENETDOWN",
	"EHOSTUNREACH",
	"ENOTCONN",
]);

/** Pure: true when `err` is a network/socket failure (not an HTTP status). */
export function isNetworkError(err) {
	if (!err) return false;
	const code = err && err.code ? String(err.code).toUpperCase() : "";
	if (NETWORK_ERROR_CODES.has(code)) return true;
	const name = err && err.name ? String(err.name) : "";
	if (name === "AbortError") return true; // fetch timeout / aborted request
	const msg = String(err && err.message ? err.message : err).toLowerCase();
	return /network|socket|connection refused|connection reset|timed out|aborted|getaddrinfo|failed to fetch|fetch failed|fetch:/.test(msg);
}

// Process-level stickiness for `auto`: once WARP was the only working path,
// later requests try it first.
let warpPreferred = false;
let lastEgress = undefined;

/** Pure: the upstream headers for one egress attempt. `wireMode` "v2" adds the
 *  three headers the v2 client sends besides the v1 set
 *  (packages/core/src/session/model-request.ts:313-324). For a root session
 *  `affinity` is the session id, so both headers carry it. Default "v1" is
 *  byte-identical to the previous behaviour. */
export function egressHeaders(config) {
	const headers = {
		"content-type": "application/json",
		"user-agent": config.userAgent,
		authorization: `Bearer ${config.apiKey}`,
		"x-opencode-session": config.session,
		"x-opencode-session-id": config.session,
	};
	if (config.wireMode === "v2") {
		headers["x-session-affinity"] = config.session;
		headers["X-Session-Id"] = config.session;
		headers["x-opencode-client"] = "opencode";
	}
	return headers;
}

function egressFetch(config, pathname, { body, proxyUrl } = {}, egress) {
	const opts = {
		method: "POST",
		headers: egressHeaders(config),
		body,
	};
	// S3: an override names one exit (the credential is the only channel that
	// survives CONNECT, L5). Every caller that passes no override gets exactly the
	// proxy URL it got before, byte for byte — an older binary sees no difference.
	// Loopback never crosses the tunnel. An IPv6-only MASQUE stack has no loopback
	// to reach, so a proxied request to 127.0.0.1/localhost can only fail — and
	// failing it through the proxy costs far more than the request: the exit that
	// carried it is marked unhealthy and benched, which burns an enrollment and
	// leaves the pool thinner than the request deserved. Whatever upstream is
	// configured, a loopback destination is fetched directly.
	const upstreamUrl = toUpstreamUrl(config.upstream, pathname);
	if (egress === "warp" && !isLoopbackDestination(upstreamUrl)) {
		opts.proxy = proxyUrl ?? config.warpProxy;
	}
	return fetch(upstreamUrl, opts);
}

/** Is this destination the machine itself? Loopback is not reachable through an
 *  IPv6-only tunnel, so it must never be handed to a proxy. */
export function isLoopbackDestination(value) {
	try {
		const host = new URL(String(value)).hostname.toLowerCase();
		return host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(host);
	} catch {
		// An unparseable destination is not a loopback claim; let the caller fail
		// on its own terms instead of silently changing how it is fetched.
		return false;
	}
}

/** Pure: per-request warp mode (relay-warp-hot-reload). Precedence: the
 *  normalized env override, then the normalized value from the config file,
 *  then "off". Exported for tests. */
export function resolveWarpModeHot(override, fileValue) {
	return normalizeWarpMode(override) ?? normalizeWarpMode(fileValue) ?? "off";
}

/** Normalize a wire mode: "v1" | "v2", or undefined for anything else. */
export function normalizeWireMode(value) {
	const text = typeof value === "string" ? value.trim().toLowerCase() : "";
	return text === "v1" || text === "v2" ? text : undefined;
}

/** Per-request wire mode (relay-wire-hot-reload). Precedence: the env override,
 *  then the extension's config file, then "v1" — the header set every shipped
 *  install already sends, so an absent field changes nothing. */
export function resolveWireModeHot(override, fileValue) {
	return normalizeWireMode(override) ?? normalizeWireMode(fileValue) ?? "v1";
}

/** The `wireMode` field of the extension's config file, or undefined on any
 *  missing/foreign/malformed file. Never throws, so the caller keeps the last
 *  known mode. */
export function readFileWireMode(path) {
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
		return normalizeWireMode(parsed && typeof parsed === "object" ? parsed.wireMode : undefined);
	} catch {
		return undefined;
	}
}

/** Read the extension's persisted config file and return its normalized warp
 *  mode, or undefined on any missing/foreign/malformed file so the caller can
 *  keep the last known mode. Never throws. */
export function readFileWarpMode(path) {
	try {
		const raw = readFileSync(path, "utf8");
		// Strip a UTF-8 BOM (Windows editors) so JSON.parse cannot reject the file.
		const parsed = JSON.parse(raw.startsWith("﻿") ? raw.slice(1) : raw);
		const value =
			parsed && typeof parsed === "object" ? parsed.warpEnabled ?? parsed.warpMode : undefined;
		return normalizeWarpMode(value);
	} catch {
		return undefined;
	}
}

/** Read the exit-selection mode from that same config file, or undefined on a
 *  missing/foreign/malformed file so the caller keeps the last known mode.
 *  Never throws. An absent key is not an error: it means today's rule. */
export function readFileWarpExitMode(path) {
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
		return normalizeWarpExitMode(parsed && typeof parsed === "object" ? parsed.warpExitMode : undefined);
	} catch {
		return undefined;
	}
}

/** Hot reload (relay-warp-hot-reload): re-read the warp mode from the config
 *  file the extension points at via RELAY_CONFIG_PATH. A read/parse failure
 *  keeps the last known mode and never crashes the request; it warns at most
 *  once for the life of the process. A RELAY_WARP_MODE env override is
 *  absolute and pins the mode (source "env", by design). */
let warpConfigWarned = false;
function refreshWarpMode(config) {
	if (config.warpModeSource === "env" || !config.warpConfigPath) return;
	const fileMode = readFileWarpMode(config.warpConfigPath);
	if (fileMode) {
		config.warpMode = fileMode;
		return;
	}
	if (!warpConfigWarned) {
		warpConfigWarned = true;
		process.stderr.write(
			`pi-free-bridge relay: could not read a warp mode from ${config.warpConfigPath} — ` +
				`keeping ${config.warpMode}\n`,
		);
	}
}

/** Hot reload (relay-wire-hot-reload): re-read the wire mode from the same
 *  config file the warp mode uses. An absent field is normal — it means v1, the
 *  header set every shipped install sends — so nothing is warned about and the
 *  last known mode stands. A RELAY_WIRE_MODE env override pins the mode. */
function refreshWireMode(config) {
	if (config.wireModeSource === "env" || !config.wireConfigPath) return;
	const fileMode = readFileWireMode(config.wireConfigPath);
	if (fileMode) config.wireMode = fileMode;
}

/** Hot reload (relay-warp-hot-reload): re-read the exit-selection mode from the
 *  same file, with the same one-read-per-request cost. An absent field is
 *  normal — it means the default rule — so nothing is warned about and the last
 *  known mode stands. No env override exists for this switch, by contract: one
 *  store, one value, read by every surface. */
function refreshWarpExitMode(config) {
	if (!config.warpConfigPath) return;
	const fileMode = readFileWarpExitMode(config.warpConfigPath);
	config.warpExitMode = fileMode;
}

// Replacement policy of a parked exit (S9): parking is free, enrolling a new
// exit is not, so a park that is nearly over is waited out and the pool never
// churns more than a few replacements per tick.
export const WARP_POOL_MIN_PARK_SECONDS_DEFAULT = 600;
export const WARP_POOL_MIN_USABLE_DEFAULT = 1;
export const WARP_POOL_MAX_REPLACES_PER_TICK_DEFAULT = 2;

function boundedInt(value, fallback, min, max) {
	const n = Number(value);
	if (!Number.isFinite(n) || n < min || n > max) return fallback;
	return Math.floor(n);
}

/** Pure: normalize the `warpPool` config block. Absent, wrong type or
 *  out-of-range values fall back to the conservative defaults. */
export function normalizeWarpPool(value) {
	const source = value && typeof value === "object" ? value : {};
	return {
		minParkSecondsToReplace: boundedInt(
			source.minParkSecondsToReplace,
			WARP_POOL_MIN_PARK_SECONDS_DEFAULT,
			0,
			86400,
		),
		minUsableExits: boundedInt(source.minUsableExits, WARP_POOL_MIN_USABLE_DEFAULT, 0, 100),
		maxReplacesPerTick: boundedInt(
			source.maxReplacesPerTick,
			WARP_POOL_MAX_REPLACES_PER_TICK_DEFAULT,
			0,
			100,
		),
	};
}

/** Read `warpPool` from the bridge config file, or undefined when absent or
 *  unreadable so the caller keeps the last known policy. Never throws. */
export function readFileWarpPool(path) {
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
		if (!parsed || typeof parsed !== "object" || !parsed.warpPool) return undefined;
		return normalizeWarpPool(parsed.warpPool);
	} catch {
		return undefined;
	}
}

function refreshWarpPool(config) {
	if (!config.warpConfigPath) return;
	const filePool = readFileWarpPool(config.warpConfigPath);
	if (filePool) config.warpPool = filePool;
}

/** Pure: the first N exits of the pool, or the pool itself with no cap. */
export function capWarpExits(entries, max) {
	const limit = normalizeWarpMaxExits(max);
	if (!limit || !Array.isArray(entries)) return entries;
	return entries.slice(0, limit);
}

/** Read the exit cap from the bridge config file. Never throws: a missing or
 *  malformed file means "no cap". */
export function readFileWarpMaxExits(path) {
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
		return normalizeWarpMaxExits(parsed && typeof parsed === "object" ? parsed.warpMaxExits : undefined);
	} catch {
		return undefined;
	}
}

/** The proxy's `/health` body, bounded and never throwing. Undefined means the
 *  proxy did not answer or answered something that is not a health object. */
export async function readWarpProxyHealth(config) {
	const proxy = String(config?.warpProxy ?? "").trim().replace(/\/+$/, "");
	if (!proxy) return undefined;
	try {
		const res = await fetch(warpHealthUrl(config.warpProxy, config.warpHealthPath), {
			method: "GET",
			signal: AbortSignal.timeout(WARP_EXITS_TIMEOUT_MS),
		});
		if (!res.ok) return undefined;
		const body = await res.json();
		if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
		return body;
	} catch {
		return undefined;
	}
}

/** The pool size the proxy reports about itself. `desired` is the membership it
 *  actually reconciles right now (membership.json can override the startup
 *  `pool_size`); an older build only publishes `pool_size`. Read-only, bounded
 *  timeout, never throws: absent means "the proxy did not say", which the panel
 *  renders as its own state, not as zero. */
export async function readWarpProxyPoolSize(config) {
	const body = await readWarpProxyHealth(config);
	return normalizeWarpMaxExits(body?.desired) ?? normalizeWarpMaxExits(body?.pool_size);
}

/** Hot reload, same one-read-per-request cost as the other switches. */
function refreshWarpMaxExits(config) {
	if (!config.warpConfigPath) return;
	config.warpMaxExits = readFileWarpMaxExits(config.warpConfigPath);
}

/* ---- watchdog (default-on exit probing) ---------------------------------
 *
 * One timer enabled by default: every `intervalSeconds` it sends one minimal,
 * gate-shaped request through every usable exit. A 429 on an exit parks that
 * exit for the configured model (the same per-model ledger entry a live
 * request writes) and, when the proxy declares the hot-exit contract, retires
 * it and asks for a fresh one. It never counts as user traffic: it does not
 * touch the ladder's counters, the request trace or the preferred exit. The
 * only way to turn it off is an explicit `watchdog: false` / `enabled: false`. */

export const WATCHDOG_DEFAULT_INTERVAL_SECONDS = 60;
export const WATCHDOG_MIN_INTERVAL_SECONDS = 1;
export const WATCHDOG_MAX_INTERVAL_SECONDS = 86400;

/** Pure: the `watchdog` config value in its three shapes (`false` to disable,
 *  absent/`true`/object for enabled, or `{enabled, intervalSeconds, model}`).
 *  The watchdog is ON by default: only an explicit `false` or
 *  `enabled: false` turns it off. A malformed shape keeps the default-on
 *  behavior instead of silently disabling a requested probe loop. */
export function normalizeWatchdog(value) {
	const defaults = { enabled: true, intervalSeconds: WATCHDOG_DEFAULT_INTERVAL_SECONDS, model: "" };
	if (value === false) return { ...defaults, enabled: false };
	if (value === true || !value || typeof value !== "object" || Array.isArray(value)) return { ...defaults };
	const raw = Number(value.intervalSeconds);
	const intervalSeconds =
		Number.isFinite(raw) && raw >= WATCHDOG_MIN_INTERVAL_SECONDS
			? Math.min(Math.floor(raw), WATCHDOG_MAX_INTERVAL_SECONDS)
			: WATCHDOG_DEFAULT_INTERVAL_SECONDS;
	return {
		enabled: value.enabled !== false,
		intervalSeconds,
		model: typeof value.model === "string" ? value.model.trim() : "",
	};
}

/** The `watchdog` key of the bridge config file, or undefined on any
 *  missing/foreign/malformed file so the caller keeps the last known state.
 *  Never throws. */
export function readFileWatchdog(path) {
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
		return normalizeWatchdog(parsed && typeof parsed === "object" ? parsed.watchdog : undefined);
	} catch {
		return undefined;
	}
}

/** Hot reload, same one-read-per-request cost as the other switches. */
function refreshWatchdog(config) {
	if (!config.watchdogConfigPath) return;
	const file = readFileWatchdog(config.watchdogConfigPath);
	if (file) config.watchdog = file;
}

function freshWatchdogState() {
	return {
		running: false,
		lastTickAt: undefined,
		lastTickDurationMs: undefined,
		probes: 0,
		parks: 0,
		lastError: undefined,
		exits: {},
		lastHotExit: undefined,
	};
}
let watchdogState = freshWatchdogState();

/** Test-only: the live watchdog state (a shallow copy of the counters). */
export function watchdogStateForTests() {
	return { ...watchdogState, exits: { ...watchdogState.exits } };
}

/** Test-only: forget every watchdog counter (the module lives across tests). */
export function resetWatchdogStateForTests() {
	watchdogState = freshWatchdogState();
}

/** Pure: the body of a watchdog probe. It carries exactly what the gate reads
 *  (`<env>`, the `read` tool, `tool_choice`, `stream:true`) and asks for one
 *  token, so a healthy exit spends the least a request can spend. */
export function watchdogProbeBody(model, cwd) {
	const messages = ensureEnvBlock([{ role: "user", content: "ping" }], cwd);
	return JSON.stringify(
		ensureGateTools({
			model,
			stream: true,
			max_tokens: 1,
			messages,
		}),
	);
}

/** Remaining park time for an exit (ms) from the ledger: the largest deadline
 *  among `parked_until` and the per-model parks, for one model when given.
 *  `undefined` when the ledger knows nothing about this exit. */
export function exitParkRemainingMs(exitId, model, now = Date.now()) {
	let until = 0;
	let known = false;
	for (const entry of Object.values(quotaLedger?.egresses ?? {})) {
		if (!entry || entry.exit_id !== exitId) continue;
		known = true;
		const modelParks =
			entry.parked_by_model && typeof entry.parked_by_model === "object" ? entry.parked_by_model : {};
		if (model) {
			if (typeof modelParks[model] === "number" && Number.isFinite(modelParks[model])) {
				until = Math.max(until, modelParks[model]);
			}
			if (typeof entry.parked_until === "number" && Number.isFinite(entry.parked_until)) {
				until = Math.max(until, entry.parked_until);
			}
		} else {
			if (typeof entry.parked_until === "number" && Number.isFinite(entry.parked_until)) {
				until = Math.max(until, entry.parked_until);
			}
			for (const value of Object.values(modelParks)) {
				if (typeof value === "number" && Number.isFinite(value)) until = Math.max(until, value);
			}
		}
	}
	return known ? Math.max(0, until - now) : undefined;
}

/** Pure: should this parked exit be retired and replaced? A short park is
 *  waited out (enrolling a replacement costs more than the remaining time); a
 *  long park is replaced unless doing so could not even restore the pool floor
 *  (`usableAfterPark + 1 < minUsableExits`). Unknown remaining counts as long:
 *  the proxy put the exit in cooldown and nothing recorded an expiry. */
export function replacePolicyForParkedExit({ remainingMs, usableAfterPark, pool } = {}) {
	const policy = normalizeWarpPool(pool);
	if (typeof remainingMs === "number" && Number.isFinite(remainingMs)) {
		if (remainingMs <= policy.minParkSecondsToReplace * 1000) {
			return { replace: false, reason: "short_park" };
		}
	}
	if (Number.isFinite(usableAfterPark) && usableAfterPark + 1 < policy.minUsableExits) {
		return { replace: false, reason: "pool_floor" };
	}
	return { replace: true, reason: "long_park" };
}

/** One probe through one exit's credential. Returns the status the exit
 *  answered and whether the exit was parked; never throws. */
async function probeWarpExit(config, exit, model, now = Date.now()) {
	let response;
	try {
		response = await egressFetch(
			config,
			"/chat/completions",
			{ body: watchdogProbeBody(model, config.cwd), proxyUrl: proxyUrlWithExit(config.warpProxy, exit.id) },
			"warp",
		);
	} catch (err) {
		return { status: 0, error: String(err?.message ?? err), parked: false };
	}
	try {
		await response.body?.cancel?.();
	} catch {}
	if (response.status === 429) {
		parkWarpExitOn429(config, exit, response, model, now);
		return { status: 429, parked: true };
	}
	return { status: response.status, parked: false };
}

/** The tick itself: probe every usable exit, park the 429s and, when the proxy
 *  declares the hot-exit contract, retire each parked exit and ask for one new.
 *  Runs one at a time; a probe loop never stacks. */
/** The probe model when the config names none: the first free model the
 *  catalog publishes, so the toggle works without hand-writing a model name. */
async function resolveWatchdogModel(config) {
	try {
		const catalog = await relayCatalog(config);
		const list = catalog?.models ?? catalog?.data ?? [];
		if (!Array.isArray(list)) return undefined;
		const free = list
			.map((entry) => String(entry?.id ?? entry?.name ?? ""))
			.filter((id) => /free/i.test(id));
		return free[0] || undefined;
	} catch {
		return undefined;
	}
}

async function runWatchdogTick(config, wd, now) {
	watchdogState.running = true;
	const startedAt = Date.now();
	try {
		// The local egress is the first choice in `auto` mode: sample the public
		// local address on every tick, before the model lookup can skip the tick,
		// so the panel and a live local park do not go blind while no model is set.
		// The echo is throttled (never more often than the local-park recheck) and
		// runs alongside the model lookup and exit detail instead of blocking them.
		const localIpPromise = (async () => {
			if (!localIpSampleDue(now)) return { checked: false, unparked: false, throttled: true };
			try {
				return await verifyLocalIp({ now });
			} catch (err) {
				const message = String(err?.message ?? err);
				logWarpEvent("watchdog_local_ip_failed", { error: message });
				return { checked: false, unparked: false, error: message };
			}
		})();
		const localIpFields = (result) =>
			result?.checked ? { localIp: result.ip, localUnparked: result.unparked === true } : {};
		const model = wd.model || (await resolveWatchdogModel(config));
		if (!model) {
			const localIpResult = await localIpPromise;
			watchdogState.lastTickAt = now;
			watchdogState.lastError = localIpResult.error ?? "no_model";
			return { ran: false, reason: "no_model", ...localIpFields(localIpResult) };
		}
		const detailPromise = readWarpExitsDetail(config, now).catch(() => undefined);
		const [localIpResult, detail] = await Promise.all([localIpPromise, detailPromise]);
		const localFields = localIpFields(localIpResult);
		const entries = Array.isArray(detail) ? detail : [];
		const usable = entries.filter(
			(entry) => isWarpExitChoosable(entry, now) && cleanWarpExits([entry], quotaLedger, now).length > 0,
		);
		const snapshot = await readWarpSnapshot(config, now);
		const results = [];
		const parked = [];
		const exits = {};
		for (const exit of usable) {
			const outcome = await probeWarpExit(config, exit, model, now);
			exits[exit.id] = {
				at: Date.now(),
				model,
				status: outcome.status,
				parked: outcome.parked === true,
			};
			results.push({ exitId: exit.id, ...outcome });
			if (outcome.parked) parked.push(exit);
		}
		let hotExit;
		if (parked.length > 0 && hotExitCapable(snapshot)) {
			hotExit = [];
			const poolPolicy = normalizeWarpPool(config.warpPool);
			const usableAfterPark = Math.max(0, usable.length - parked.length);
			let replaced = 0;
			for (const exit of parked) {
				const remainingMs = exitParkRemainingMs(exit.id, model, now);
				const decision = replacePolicyForParkedExit({ remainingMs, usableAfterPark, pool: poolPolicy });
				if (!decision.replace) {
					hotExit.push({
						exitId: exit.id,
						retired: false,
						reason: decision.reason,
						...(remainingMs !== undefined ? { remainingMs } : {}),
					});
					continue;
				}
				if (replaced >= poolPolicy.maxReplacesPerTick) {
					hotExit.push({
						exitId: exit.id,
						retired: false,
						reason: "tick_cap",
						...(remainingMs !== undefined ? { remainingMs } : {}),
					});
					continue;
				}
				const remove = await retireWarpExit(config, exit.id);
				if (remove.retired) replaced += 1;
				const add = remove.retired ? await addWarpExits(config, 1) : undefined;
				hotExit.push({
					exitId: exit.id,
					retired: remove.retired === true,
					reason: decision.reason,
					...(remainingMs !== undefined ? { remainingMs } : {}),
					...(remove.reason ? { removeReason: remove.reason } : {}),
					...(add ? { added: add.added === true, ...(add.reason ? { addReason: add.reason } : {}) } : {}),
				});
			}
			logWarpEvent("watchdog_replace_decisions", {
				model,
				usableAfterPark,
				decisions: hotExit.map((entry) => ({ exitId: entry.exitId, retired: entry.retired === true, reason: entry.reason })),
			});
		}
		watchdogState.exits = exits;
		watchdogState.probes += results.length;
		watchdogState.parks += parked.length;
		watchdogState.lastTickAt = now;
		watchdogState.lastError = undefined;
		watchdogState.lastHotExit = hotExit;
		logWarpEvent("watchdog_tick", { model, probed: results.length, parked: parked.length });
		return {
			ran: true,
			results,
			...localFields,
			...(hotExit ? { hotExit } : {}),
		};
	} catch (err) {
		watchdogState.lastTickAt = now;
		watchdogState.lastError = String(err?.message ?? err);
		return { ran: false, reason: "error", error: watchdogState.lastError };
	} finally {
		watchdogState.running = false;
		watchdogState.lastTickDurationMs = Date.now() - startedAt;
	}
}

/** The timer's entry point: reads the live config, waits for the interval and
 *  runs one tick. Exported so a test can drive it without a server. */
export async function watchdogTick(config, now = Date.now()) {
	const wd = normalizeWatchdog(config.watchdog);
	if (!wd.enabled) return { ran: false, reason: "disabled" };
	if (watchdogState.running) return { ran: false, reason: "in_flight" };
	if (
		watchdogState.lastTickAt !== undefined &&
		now - watchdogState.lastTickAt < wd.intervalSeconds * 1000
	) {
		return { ran: false, reason: "not_due" };
	}
	return runWatchdogTick(config, wd, now);
}

export { refreshWireMode };

/* relay-warp-auto-recycle (user-approved): the opencode free gate counts quota
 *  per (session, egress IP) and per UTC day, so a warp 429 means that exit IP
 *  burnt its day and only the proxy can re-enroll it. The streak that detects it
 *  counts 429s OBSERVED on the warp egress; `bumpWarp429Streak` and
 *  `needsWarpRecycle` below are the whole policy, and S12 left no timer in it:
 *  the measurement (18 enrollments in 55 minutes, never a rate-limit refusal)
 *  says a cool-down only ever blocks a recovery that would have worked. What
 *  serializes a rotation is single-flight, which is mutual exclusion, not a
 *  clock. */

/** Pure: the proxy's health URL. The path is warp-minimal's own (`health_path`
 *  in its config, handed over as `RELAY_WARP_HEALTH_PATH`); a missing or
 *  shapeless value falls back to the documented default, because probing an
 *  invented route forwards it upstream and kills the exit (L27). */
export function warpHealthUrl(proxy, path) {
	const base = String(proxy ?? "").trim().replace(/\/+$/, "") || WARP_PROXY_DEFAULT;
	const healthPath = typeof path === "string" && path.startsWith("/") ? path : WARP_HEALTH_PATH_DEFAULT;
	return `${base}${healthPath}`;
}

/** Pure: reduce a /health body to the two fields the poll reads. A body that is
 *  not an object (an HTML error page, an array) is not a health report at all.
 *  An exit entry is the name followed by its live state
 *  (`warp-18e4af... (in_use, streams=1)`), so the name is the whole identity:
 *  keeping the annotation would make a stream count that moved from 1 to 2 look
 *  like a brand new exit and confirm a rotation that never ran. */
export function warpHealthState(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
	const exits = Array.isArray(body.exits)
		? body.exits
				.filter((exit) => typeof exit === "string")
				.map((exit) => exit.trim().split(/[\s(]/, 1)[0])
				.filter((name) => name.length > 0)
		: [];
	return { recycling: body.recycling === true, exits };
}

/** Pure: did the recycle actually replace an exit (S6)? `recycling: false` is
 *  the resting state of a healthy pool, so it proves nothing on its own. The
 *  primary proof is the recycle window being observed at least once during the
 *  poll. The secondary one is an exit NAME absent from the pre-POST snapshot:
 *  names are compared, never the raw label, because the label carries the
 *  live state (`streams=1` -> `streams=2`) and that changes constantly. For
 *  this proxy the name is a fixed pool label too (L26), so that branch is only
 *  a fallback for a proxy whose exits do have distinct names. */
export function isRotationConfirmed(before, health, seenRecycling) {
	if (!health || typeof health !== "object") return false;
	if (health.recycling === true) return false;
	const current = Array.isArray(health.exits) ? health.exits : [];
	if (current.length === 0) return false;
	if (seenRecycling === true) return true;
	// No usable snapshot means no evidence, so a rotation without one is only
	// confirmable through the observed recycle window.
	const known = before && Array.isArray(before.exits) ? new Set(before.exits) : undefined;
	if (!known) return false;
	return current.some((exit) => !known.has(exit));
}

// ---------------------------------------------------------------------------
// Slice 2 — attribution, and the tunnel -> exit map it feeds (S6)
// ---------------------------------------------------------------------------
//
// The relay cannot see the CONNECT at all: Bun owns it, and `fetch({proxy})`
// exposes neither the CONNECT request nor its response headers (measured, not
// assumed). So `X-Warp-Exit` is invisible from here, and the only channel left
// is the proxy's own `/health` report.
//
// Since slice 2 that report publishes each exit as
// `<full id> (<state>, served=N, streams=N)` — always the three fields, in that
// order, no optional ones. `served` counts the CONNECT tunnels that exit
// established and never resets while the exit lives, so a delta between two
// snapshots is the one honest way to learn which exit served a request.
//
// Two consequences shape everything below. First, a counter, not a request: one
// tunnel carries many requests, so the relay learns ONCE and then reuses the
// answer (Bun reuses the tunnel — three requests, one CONNECT, measured).
// Second, the counter belongs to the EXIT, not to us: any other process on this
// machine opening a tunnel through the same proxy moves it too. That is why the
// map refuses to re-learn while it holds an answer it can still trust.

/** Pure: reduce a /health body to its exits with their counters. An older
 *  proxy publishes no `served`, which stays `undefined` rather than defaulting
 *  to zero: "no evidence" and "zero tunnels" are different answers, and only
 *  the first one forbids learning the map. */
export function warpExitSnapshot(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
	const exits = [];
	for (const entry of Array.isArray(body.exits) ? body.exits : []) {
		if (typeof entry !== "string") continue;
		const open = entry.indexOf("(");
		const id = (open === -1 ? entry : entry.slice(0, open)).trim();
		if (!id) continue;
		const inner = open === -1 ? "" : entry.slice(open + 1, entry.lastIndexOf(")"));
		const fields = inner
			.split(",")
			.map((field) => field.trim())
			.filter((field) => field.length > 0);
		const counter = (name) => {
			const field = fields.find((candidate) => candidate.startsWith(`${name}=`));
			if (!field) return undefined;
			const value = Number.parseInt(field.slice(name.length + 1), 10);
			return Number.isInteger(value) ? value : undefined;
		};
		exits.push({
			id,
			state: fields.length > 0 ? fields[0] : undefined,
			served: counter("served"),
			streams: counter("streams"),
		});
	}
	// The pool's own count of exits that can serve new work. A body without it
	// stays `undefined`: "no count" and "no healthy exit" are different answers,
	// and only the caller knows which policy the first one deserves.
	const healthy = Number.isInteger(body.healthy) && body.healthy >= 0 ? body.healthy : undefined;
	// S14 of the proxy contract: the hot-exit verbs are declared as a sibling
	// object; absent means a legacy build and the relay must not touch them.
	const exitControl = warpExitControl(body);
	return {
		recycling: body.recycling === true,
		exits,
		healthy,
		...(exitControl ? { exitControl } : {}),
	};
}

/** Pure: is any exit in this snapshot parked (S13)? An exit in `cooldown` was
 *  parked by the proxy for 30 minutes after it burnt its quota, and the parks
 *  are only cleared by enrolling fresh exits — a targeted swap replaces one exit
 *  and leaves every park in place. So a parked pool is the recycle's case, in the
 *  manual sweep and in the automatic ladder alike. */
export function hasParkedExit(snapshot) {
	return Boolean(
		snapshot &&
			Array.isArray(snapshot.exits) &&
			snapshot.exits.some((exit) => exit && exit.state === "cooldown"),
	);
}

/** Pure: what moved between two snapshots. Only exits present in BOTH are
 *  compared: the contract guarantees a NEW id per enrollment, so a fresh id
 *  starts from zero and comparing it against nothing would invent a delta. A
 *  single exit that advanced by exactly one tunnel is the only learnable
 *  answer; two exits, or one that jumped by more, mean the window saw tunnels
 *  that may not be ours, and that must never be guessed around. */
export function servedDelta(before, after) {
	const result = { learned: undefined, changed: [], gone: [], unchanged: true, ambiguous: false };
	if (!after || !Array.isArray(after.exits)) return result;
	const prior = new Map();
	if (before && Array.isArray(before.exits)) {
		for (const exit of before.exits) prior.set(exit.id, exit.served);
	}
	for (const exit of after.exits) {
		if (!prior.has(exit.id)) continue;
		const was = prior.get(exit.id);
		if (typeof was !== "number" || typeof exit.served !== "number") continue;
		if (exit.served > was) result.changed.push({ id: exit.id, delta: exit.served - was });
	}
	const alive = new Set(after.exits.map((exit) => exit.id));
	for (const id of prior.keys()) if (!alive.has(id)) result.gone.push(id);
	result.unchanged = result.changed.length === 0;
	result.ambiguous =
		result.changed.length > 1 || (result.changed.length === 1 && result.changed[0].delta !== 1);
	if (!result.ambiguous && result.changed.length === 1) result.learned = result.changed[0].id;
	return result;
}

/** Pure: the tunnel -> exit map, and the policy that keeps it honest (D8).
 *  `mapValid` is the caller's statement that the exit it holds still exists and
 *  was not just swapped — when it is false the previous answer is dead and a
 *  single delta is the new truth. While the map is valid the answer is sticky:
 *  our tunnel is reused, so its counter must not move, and any movement is
 *  either foreign traffic (another exit, keep ours) or a contradiction (our own
 *  exit, drop it). Ambiguity drops it too. Dropping is cheap and self-healing:
 *  an empty map is learned again on the next window, and until then the caller
 *  does not rotate at all. */
export function updateTunnelExit(previous, delta, { mapValid = false } = {}) {
	if (!delta || delta.unchanged) return { exitId: previous, decision: "kept" };
	if (delta.ambiguous) return { exitId: undefined, decision: "knockout" };
	if (!delta.learned) return { exitId: previous, decision: "kept" };
	if (!previous || mapValid === false) return { exitId: delta.learned, decision: "learned" };
	if (delta.learned === previous) return { exitId: undefined, decision: "knockout" };
	return { exitId: previous, decision: "ignored_foreign" };
}

/** How short a `retry-after` makes waiting cheaper than re-enrolling. A swap
 *  spends one Cloudflare enrollment, and under a 429 storm enrollments are the
 *  scarce thing, so a window measured in seconds is not worth one. */
const SWAP_MIN_RETRY_AFTER_MS = (() => {
	const n = Number.parseInt(process.env.RELAY_WARP_SWAP_MIN_RETRY_AFTER_MS ?? "", 10);
	return Number.isInteger(n) && n >= 0 ? n : 120_000;
})();

/** Pure: whether the ladder may spend a targeted swap on this 429 (S7, S9).
 *  No attributed exit means no target, and rotating without a target is the
 *  blind swap the proxy's own contract warns against (the body-less default
 *  picks by live streams, and by the time we decide the culprit is idle). */
export function decideWarpSwap({
	exitId,
	retryAfterMs,
	enabled = true,
	unavailable = false,
	inFlight = false,
	healthy,
	parked = false,
	shortWindowMs = SWAP_MIN_RETRY_AFTER_MS,
} = {}) {
	if (unavailable) return { swap: false, reason: "unavailable" };
	if (!enabled) return { swap: false, reason: "disabled" };
	// S13: a parked exit is a pool-level fact, so it is judged before the target
	// is: no exit the swap could name is the reason the pool is empty, and only
	// fresh enrollments clear the 30 minute parks a swap never touches.
	if (parked) return { swap: false, reason: "cooldown" };
	if (!exitId) return { swap: false, reason: "no_attribution" };
	// The swap drains the exit that served the 429, so it may only run while the
	// pool still has a standby to serve the retry: draining the last serving exit
	// would trade a 429 for a dead pool. Only a count is judged here, so a caller
	// that could not read the pool passes `0` and an unknown pool is not a standby
	// either — when in doubt, do not rotate.
	if (healthy !== undefined && !(healthy >= 2)) return { swap: false, reason: "no_standby" };
	// S12: single-flight, never a cool-down. A second 429 is a second signal, and
	// a timer here only ever blocked a recovery that would have worked.
	if (inFlight) return { swap: false, reason: "in_flight" };
	if (typeof retryAfterMs === "number" && retryAfterMs >= 0 && retryAfterMs < shortWindowMs) {
		return { swap: false, reason: "short_retry_after" };
	}
	return { swap: true, reason: "ok" };
}

/** Pure: S10's kill switch. Only an explicit `0` turns the swap off; unset,
 *  empty or garbage all mean "on", so a typo cannot silently disable the
 *  ladder and leave the user back where this slice started. */
export function warpSwapEnabled(value) {
	return String(value ?? "").trim() !== "0";
}

/** Pure: S18's kill switch. Only an explicit `0` turns the resend off; unset,
 *  empty or garbage all mean "on", so a typo cannot silently disable it. */
export function warpResendEnabled(value) {
	return String(value ?? "").trim() !== "0";
}

const WARP_RESEND_ENABLED = warpResendEnabled(process.env.RELAY_WARP_RETRY_AFTER_RECYCLE);
const WARP_SWAP_ENABLED = warpSwapEnabled(process.env.RELAY_WARP_SWAP);
/** A rotation takes ~4s end to end (L26). 10s covers a slow enroll without
 *  holding the client past its own patience. */
const ROTATION_TIMEOUT_MS = 10_000;
const ROTATION_POLL_MS = 250;
let rotationTimeoutMs = ROTATION_TIMEOUT_MS;
let rotationPollMs = ROTATION_POLL_MS;

/** Pure: only WARP-egress outcomes move the streak — a warp 429 extends it and
 *  a warp success resets it. LOCAL results say nothing about the exit IP: a
 *  local 429 is not exit evidence, and the local fallback 200 that delivered
 *  the response must not erase the warp 429s observed before it. */
export function bumpWarp429Streak(streak, status, egress) {
	if (egress !== "warp") return streak;
	if (status === 429) return streak + 1;
	if (typeof status === "number" && status < 400) return 0;
	return streak;
}

// S5: token saver — outgoing tool-output compaction.
// Adapted from RTK command filters (https://github.com/rtk-ai/rtk, Apache-2.0,
// CLI command-filter half only; no BUSL-1.1 proxy/engine code) and
// dsh-our-free-model (https://github.com/Ebony-Vinyl/dsh-our-free-model, MIT).
// See LICENSE for third-party notices.

const TOKEN_SAVER_RAW_CAP = 10 * 1024 * 1024;
const TOKEN_SAVER_MIN_SIZE = 500;
const TOKEN_SAVER_DETECT_WINDOW = 1024;
const GIT_DIFF_HUNK_MAX_LINES = 100;
const SMART_TRUNCATE_HEAD = 120;
const SMART_TRUNCATE_TAIL = 60;
const SMART_TRUNCATE_MIN_LINES = 250;

const BUILD_SUMMARY_ROW = /^(?:(?:added|removed|changed|audited|installed)\s+\d+\s+package|Finished\s+|BUILD SUCCESS|\d+\s+(?:vulnerabilities|packages?|warnings?|errors?)|Successfully (?:installed|built)|To address .* issues|Run `npm (?:audit|fund)`)|packages are looking for funding/i;
const BUILD_ERROR_ROW = /^(?:npm (?:ERR!|error)|yarn error|\[ERROR\]|BUILD FAILED)/i;
const BUILD_DEPRECATION_ROW = /^npm warn deprecated/i;
const BUILD_WARNING_ROW = /^(?:npm warn|yarn warn|\[WARNING\])/i;
const BUILD_DIAGNOSTIC_START = /^error(?:\[|:)/i;
const BUILD_WARNING_DIAGNOSTIC_START = /^warning(?:\[|:)/i;
const BUILD_DIAGNOSTIC_CONTINUATION = /^\s*(?:-->|\||\d+\s*\||=)/;
const BUILD_COMPILING_ROW = /^Compiling\s+\S+/i;
const BUILD_DOWNLOAD_ROW = /^(?:Downloading\s+\S+|Fetching\s+)/i;

export function compactBuildOutput(input) {
	const errors = [];
	const warnings = [];
	const deprecated = [];
	const summaries = [];
	let warningCount = 0;
	let deprecationCount = 0;
	let compiled = 0;
	let downloaded = 0;
	let inDiagnostic = false;

	let offset = 0;
	for (;;) {
		const newline = input.indexOf("\n", offset);
		const end = newline < 0 ? input.length : newline;
		const row = input.slice(offset, end);
		const text = row.trim();

		if (inDiagnostic && text !== "" && BUILD_DIAGNOSTIC_CONTINUATION.test(row)) {
			errors.push(row);
		} else {
			inDiagnostic = false;
			if (BUILD_ERROR_ROW.test(text)) {
				errors.push(row);
			} else if (BUILD_DEPRECATION_ROW.test(text)) {
				deprecationCount += 1;
				if (deprecated.length < 3) deprecated.push(row);
			} else if (BUILD_WARNING_ROW.test(text)) {
				warningCount += 1;
				if (warnings.length < 5) warnings.push(row);
			} else if (BUILD_DIAGNOSTIC_START.test(text) || text.startsWith("error -->")) {
				errors.push(row);
				inDiagnostic = true;
			} else if (BUILD_WARNING_DIAGNOSTIC_START.test(text) || text.startsWith("warning -->")) {
				warningCount += 1;
				if (warnings.length < 5) warnings.push(row);
				inDiagnostic = true;
			} else if (BUILD_COMPILING_ROW.test(text)) {
				compiled += 1;
			} else if (BUILD_DOWNLOAD_ROW.test(text)) {
				downloaded += 1;
			} else if (BUILD_SUMMARY_ROW.test(text)) {
				summaries.push(row);
			}
		}

		if (newline < 0) break;
		offset = newline + 1;
	}

	const head = deprecated.slice();
	if (deprecationCount > 3) head.push(`... +${deprecationCount - 3} more deprecated packages`);
	if (compiled > 0) head.push(`Compiled ${compiled} packages`);
	if (downloaded > 0) head.push(`Downloaded ${downloaded} packages`);

	let result = head.join("\n");
	const append = (row) => {
		result += `${result ? "\n" : ""}${row}`;
	};
	for (const row of errors) append(row);
	for (const row of warnings) append(row);
	if (warningCount > 5) append(`... +${warningCount - 5} more warnings`);
	for (const row of summaries) append(row);
	return result || input;
}
compactBuildOutput.filterName = "build-output";

const DIFF_TRUNCATION_NOTE =
	"[diff truncated by pi-free-bridge; disable tool-output compression and request the diff again]";

export function compactGitDiff(input, maxLines = 500) {
	const output = [];
	let file = "";
	let added = 0;
	let removed = 0;
	let shown = 0;
	let omitted = 0;
	let inHunk = false;
	let truncated = false;

	const flushOmitted = () => {
		if (omitted === 0) return;
		output.push(`  ... (${omitted} lines truncated)`);
		truncated = true;
		omitted = 0;
	};
	const flushCounts = () => {
		if (file && (added > 0 || removed > 0)) output.push(`  +${added} -${removed}`);
	};

	let offset = 0;
	for (;;) {
		const newline = input.indexOf("\n", offset);
		const end = newline < 0 ? input.length : newline;
		const row = input.slice(offset, end);

		if (row.startsWith("diff --git") || row.startsWith("@@")) {
			flushOmitted();
			shown = 0;
			inHunk = row.startsWith("@@");
			if (inHunk) {
				output.push(`  ${row}`);
			} else {
				flushCounts();
				const marker = row.indexOf(" b/");
				file = marker < 0 ? "unknown" : row.slice(marker + 3);
				output.push(`\n${file}`);
				added = 0;
				removed = 0;
			}
		} else if (inHunk) {
			const isAddition = row[0] === "+" && !row.startsWith("+++");
			const isDeletion = row[0] === "-" && !row.startsWith("---");
			if (isAddition) added += 1;
			if (isDeletion) removed += 1;
			if (isAddition || isDeletion) {
				if (shown < GIT_DIFF_HUNK_MAX_LINES) {
					output.push(`  ${row}`);
					shown += 1;
				} else {
					omitted += 1;
				}
			} else if (shown > 0 && shown < GIT_DIFF_HUNK_MAX_LINES && row[0] !== "\\") {
				output.push(`  ${row}`);
				shown += 1;
			}
		}

		if (output.length >= maxLines) {
			output.push("\n... (more changes truncated)");
			truncated = true;
			break;
		}
		if (newline < 0) break;
		offset = newline + 1;
	}

	flushOmitted();
	flushCounts();
	if (truncated) output.push(DIFF_TRUNCATION_NOTE);
	return output.join("\n");
}
compactGitDiff.filterName = "git-diff";

export function compactSmartTruncate(input) {
	let count = 1;
	let headEnd = input.length;
	let position = input.indexOf("\n");
	while (position !== -1) {
		if (count === SMART_TRUNCATE_HEAD) headEnd = position;
		count += 1;
		position = input.indexOf("\n", position + 1);
	}
	if (count < SMART_TRUNCATE_MIN_LINES) return input;

	let tailStart = input.length;
	for (let line = 0; line < SMART_TRUNCATE_TAIL; line += 1) {
		tailStart = input.lastIndexOf("\n", tailStart - 1);
	}
	const removed = count - SMART_TRUNCATE_HEAD - SMART_TRUNCATE_TAIL;
	return `${input.slice(0, headEnd)}\n... +${removed} lines truncated\n${input.slice(tailStart + 1)}`;
}
compactSmartTruncate.filterName = "smart-truncate";

const TOKEN_SAVER_SIGNALS = [
	[/^(?:diff --git |@@ )/m, compactGitDiff],
	[
		/^(?:npm (?:warn|error|ERR!)|yarn (?:warn|error)|\s*Compiling\s+\S+|\s*Downloading\s+\S+|added \d+ package|\[ERROR\]|BUILD (?:SUCCESS|FAILED)|\s*Finished\s+|Successfully (?:installed|built)|ERROR:)/im,
		compactBuildOutput,
	],
];

function reachesTruncationThreshold(text) {
	let count = 1;
	let position = -1;
	while (count < SMART_TRUNCATE_MIN_LINES) {
		position = text.indexOf("\n", position + 1);
		if (position < 0) return false;
		count += 1;
	}
	return true;
}

export function autoDetectToolFilter(text) {
	if (typeof text !== "string") return null;
	const head = text.slice(0, TOKEN_SAVER_DETECT_WINDOW);
	for (const [pattern, filter] of TOKEN_SAVER_SIGNALS) {
		if (pattern.test(head)) return filter;
	}
	if (reachesTruncationThreshold(text)) return compactSmartTruncate;
	return null;
}

function safeApplyToolFilter(filter, text) {
	if (typeof filter !== "function") return text;
	try {
		const result = filter(text);
		return typeof result === "string" ? result : text;
	} catch {
		return text;
	}
}

function compressToolText(text, stats, shape, detect) {
	const before = text.length;
	stats.bytesBefore += before;
	let result = text;
	if (before >= TOKEN_SAVER_MIN_SIZE && before <= TOKEN_SAVER_RAW_CAP) {
		const filter = detect(text);
		if (filter !== null) {
			const candidate = safeApplyToolFilter(filter, text);
			if (candidate.length > 0 && candidate.length < before) {
				result = candidate;
				stats.hits.push({ shape, filter: filter.filterName || filter.name || "filter", saved: before - candidate.length });
			}
		}
	}
	stats.bytesAfter += result.length;
	return result;
}

function compactContentValue(content, stats, stringShape, arrayShape, detect) {
	if (typeof content === "string") {
		const next = compressToolText(content, stats, stringShape, detect);
		return next === content ? content : next;
	}
	if (!Array.isArray(content)) return content;
	let changed = false;
	const nextParts = content.map((part) => {
		if (!part || part.type !== "text" || typeof part.text !== "string") return part;
		const nextText = compressToolText(part.text, stats, arrayShape, detect);
		if (nextText === part.text) return part;
		changed = true;
		return { ...part, text: nextText };
	});
	return changed ? nextParts : content;
}

/** Pure, fail-open: compact non-error tool outputs in an outgoing body without
 *  mutating the caller's object or touching system/user/assistant turns. */
export function compressToolOutputs(body, options = true) {
	const enabled = options !== false && (options === null || typeof options !== "object" || options.enabled !== false);
	const detect = options && typeof options === "object" && typeof options.detect === "function"
		? options.detect
		: autoDetectToolFilter;
	const stats = { enabled, bytesBefore: 0, bytesAfter: 0, saved: 0, hits: [] };
	if (!enabled || !body || typeof body !== "object" || !Array.isArray(body.messages)) {
		return { body, stats };
	}
	try {
		let anyChanged = false;
		const nextMessages = body.messages.map((item) => {
			if (!item || typeof item !== "object") return item;
			if (item.role === "tool") {
				if (item.is_error === true || item.isError === true || item.status === "error") return item;
				const nextContent = compactContentValue(item.content, stats, "openai-tool", "openai-tool-array", detect);
				if (nextContent === item.content) return item;
				anyChanged = true;
				return { ...item, content: nextContent };
			}
			if (Array.isArray(item.content)) {
				let blockChanged = false;
				const nextBlocks = item.content.map((block) => {
					if (!block || block.type !== "tool_result" || block.is_error === true || block.isError === true) return block;
					const nextContent = compactContentValue(block.content, stats, "claude-string", "claude-array", detect);
					if (nextContent === block.content) return block;
					blockChanged = true;
					return { ...block, content: nextContent };
				});
				if (!blockChanged) return item;
				anyChanged = true;
				return { ...item, content: nextBlocks };
			}
			return item;
		});
		stats.saved = stats.bytesBefore - stats.bytesAfter;
		return { body: anyChanged ? { ...body, messages: nextMessages } : body, stats };
	} catch {
		stats.bytesAfter = stats.bytesBefore - stats.hits.reduce((sum, hit) => sum + hit.saved, 0);
		stats.saved = stats.bytesBefore - stats.bytesAfter;
		return { body, stats };
	}
}

let tokenSaverStats = { blocksCompacted: 0, bytesBefore: 0, bytesAfter: 0, bytesSaved: 0 };
let lastRequestTrace = undefined;

// S6: per-stage request diagnostics (`received -> body_received -> dispatch -> first_delta -> finished|aborted`).
// Only server-generated requestId, stripped pathname, monotonic timestamps, HTTP status,
// and outcome are ever recorded; never bodies, headers, keys, or model names.

export function hasUpstreamDelta(chunkText) {
	if (typeof chunkText !== "string" || chunkText.length === 0) return false;
	const lines = chunkText.split(/\r?\n/);
	let sawSseControl = false;
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith(":")) {
			sawSseControl = true;
			continue;
		}
		if (line === "data" || line.startsWith("data:")) {
			sawSseControl = true;
			const payload = (line === "data" ? "" : line.slice(5)).trim();
			if (payload && payload !== "[DONE]") return true;
			continue;
		}
		if (line.startsWith("event:") || line.startsWith("id:") || line.startsWith("retry:")) {
			sawSseControl = true;
			continue;
		}
		return true;
	}
	return !sawSseControl && chunkText.trim().length > 0;
}

function normalizeTracePath(pathname) {
	const raw = String(pathname ?? "/");
	const q = raw.indexOf("?");
	const clean = q >= 0 ? raw.slice(0, q) : raw;
	return clean.replace(/\/+$/, "") || "/";
}

export function createRequestTrace(req, res, pathname, options = {}) {
	const nowFn = typeof options.now === "function" ? options.now : Date.now;
	const monoFn = typeof options.monotonicNow === "function" ? options.monotonicNow : () => performance.now();
	const onTrace = typeof options.onTrace === "function"
		? options.onTrace
		: (ev) => logWarpEvent("request_stage", ev);
	const onEnd = typeof options.onEnd === "function" ? options.onEnd : undefined;

	const requestId = randomBytes(16).toString("hex");
	const path = normalizeTracePath(pathname);
	const startedMono = monoFn();
	let lastElapsed = 0;
	let lastAt = nowFn();
	let sawFirstDelta = false;
	let ended = false;
	const stages = {};
	let finalRecord = null;

	const emit = (stage, extra = {}) => {
		if (ended) return;
		const rawElapsed = Math.round((monoFn() - startedMono) * 1000) / 1000;
		const elapsedMs = Math.max(lastElapsed, Number.isFinite(rawElapsed) ? rawElapsed : lastElapsed);
		lastElapsed = elapsedMs;
		const wall = nowFn();
		const at = Math.max(lastAt, Number.isFinite(wall) ? wall : lastAt);
		lastAt = at;
		stages[stage] = { at, elapsedMs };
		try {
			onTrace({ requestId, path, stage, at, elapsedMs, ...extra });
		} catch {
			/* diagnostics must never interrupt or fail a request */
		}
	};

	const end = (stage) => {
		if (ended) return;
		const status = res?.headersSent ? (res.statusCode ?? res.status ?? null) : null;
		const outcome = stage === "aborted" ? "aborted" : (status !== null && status >= 400 ? "failed" : "completed");
		emit(stage, { status, outcome });
		ended = true;
		finalRecord = { requestId, path, stages: { ...stages }, status, outcome };
		req?.off?.("aborted", onAbort);
		res?.off?.("finish", onFinish);
		res?.off?.("close", onClose);
		try {
			onEnd?.(finalRecord);
		} catch {
			/* ignore */
		}
	};

	const onAbort = () => end("aborted");
	const onFinish = () => end("finished");
	const onClose = () => end(res?.writableFinished || res?.writableEnded ? "finished" : "aborted");

	req?.once?.("aborted", onAbort);
	res?.once?.("finish", onFinish);
	res?.once?.("close", onClose);

	emit("received");

	return {
		requestId,
		// S1 (ladder-refill): the ladder's budget is measured from the same
		// monotonic origin `received` was stamped at, so "how much has this request
		// spent" is one number with one source and never a second clock.
		startedMono,
		monotonicNow: monoFn,
		step(stage, extra) {
			emit(stage, extra);
		},
		markFirstDelta() {
			if (sawFirstDelta || ended) return;
			sawFirstDelta = true;
			emit("first_delta");
		},
		end,
		getRecord() {
			return finalRecord ?? { requestId, path, stages: { ...stages }, status: null, outcome: null };
		},
	};
}

// S1: typed failure classifier (ported from dsh-our-free-model src/route/classify.js).
// L3 exception: rate_limit (daily quota) keeps the full retry-after without the
// 30-minute provider cap (`MAX_PROVIDER_COOLDOWN_MS`), because capping 21.7h to 30m
// would make the relay re-hammer a spent quota the same day.
export const FAILURE_KIND = Object.freeze(
	Object.fromEntries(
		[
			"invalid_request",
			"context_window",
			"auth",
			"permission",
			"billing",
			"rate_limit",
			"overloaded",
			"timeout",
			"upstream",
			"unavailable",
			"aborted",
			"unknown",
		].map((name) => [name.toUpperCase(), name]),
	),
);
export const FAILURE_SCOPE = Object.freeze(
	Object.fromEntries(["request", "account", "provider", "transient"].map((name) => [name.toUpperCase(), name])),
);
export const COOLDOWN_LONG_MS = 120_000;
export const COOLDOWN_SHORT_MS = 5_000;
export const TRANSIENT_COOLDOWN_MS = 30_000;
export const MAX_PROVIDER_COOLDOWN_MS = 1_800_000;
export const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS = 300_000;
export const BACKOFF_MAX_LEVEL = 15;

export function backoffFor(level) {
	const exponent = Number.isFinite(level) ? Math.min(14, Math.max(0, Math.floor(level) - 1)) : 0;
	return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exponent);
}

function failurePolicy(kind, scope, duration, retryable = duration < 0) {
	return { kind, scope, retryable, ...(duration < 0 ? { backoff: true } : { cooldownMs: duration }) };
}

const ACCOUNT_AUTH = failurePolicy("auth", "account", COOLDOWN_LONG_MS);
const ACCOUNT_PERMISSION = failurePolicy("permission", "account", COOLDOWN_LONG_MS);
const ACCOUNT_RATE = failurePolicy("rate_limit", "account", -1);
const PROVIDER_CAPACITY = failurePolicy("overloaded", "provider", -1);
const MISSING_MODEL = failurePolicy("unavailable", "account", COOLDOWN_LONG_MS);
const TRANSIENT_SERVER = failurePolicy("upstream", "transient", TRANSIENT_COOLDOWN_MS, true);

const TEXT_RULES = [
	{ text: "no credentials", ...ACCOUNT_AUTH },
	{ text: "request not allowed", ...failurePolicy("permission", "account", COOLDOWN_SHORT_MS) },
	{ text: "improperly formed request", ...failurePolicy("invalid_request", "account", COOLDOWN_LONG_MS) },
	{ text: "too many requests", ...ACCOUNT_RATE },
	{ text: "rate limit", ...ACCOUNT_RATE },
	{ text: "quota exceeded", ...ACCOUNT_RATE },
	{ text: "overloaded", ...PROVIDER_CAPACITY },
	{ text: "capacity", ...PROVIDER_CAPACITY },
];

const STATUS_RULES = new Map([
	[401, ACCOUNT_AUTH],
	[402, failurePolicy("billing", "account", COOLDOWN_LONG_MS)],
	[403, ACCOUNT_PERMISSION],
	[404, MISSING_MODEL],
	[429, ACCOUNT_RATE],
]);

const CODE_VERDICTS = Object.assign(Object.create(null), {
	aborted: failurePolicy("aborted", "request", 0),
	timeout: failurePolicy("timeout", "transient", TRANSIENT_COOLDOWN_MS, true),
	transport: failurePolicy("unavailable", "transient", TRANSIENT_COOLDOWN_MS, true),
	server: TRANSIENT_SERVER,
	stream_cut: TRANSIENT_SERVER,
	empty_response: TRANSIENT_SERVER,
	client_error: failurePolicy("invalid_request", "request", 0),
	invalid_credential: ACCOUNT_AUTH,
	invalid_api_key: ACCOUNT_AUTH,
	unauthorized: ACCOUNT_AUTH,
	permission_denied: ACCOUNT_PERMISSION,
	forbidden: ACCOUNT_PERMISSION,
	rate_limit: ACCOUNT_RATE,
	region_blocked: failurePolicy("unavailable", "provider", 0),
	lane_locked: failurePolicy("unavailable", "provider", 0),
	authorization_required: failurePolicy("auth", "provider", 0),
});

const CONTEXT_WINDOW_CODES = ["context_length_exceeded", "model_context_window_exceeded"];
const CONTEXT_WINDOW_MARKERS = [
	"context_length_exceeded",
	"maximum context length",
	"context window exceeded",
	"exceeds the context window",
	"prompt is too long",
];
const MARKER_RULES = [
	{ marker: "rate_limit", ...ACCOUNT_RATE },
	{ marker: "resourceexhausted", ...PROVIDER_CAPACITY },
	{ marker: "resource exhausted", ...PROVIDER_CAPACITY },
	{ marker: "resource_exhausted", ...PROVIDER_CAPACITY },
	{ marker: "limit reached", ...PROVIDER_CAPACITY },
	{ marker: "internal_server_error", ...TRANSIENT_SERVER },
	{ marker: "internal server error", ...TRANSIENT_SERVER },
	{ marker: "model_not_found", ...MISSING_MODEL },
];
const OVERLOAD_STATUSES = new Set([502, 503, 504, 529]);

function verdictOf(kind, scope, { retryable = false, cooldownMs = 0, cooldownLevel = 0, rule = "default" } = {}) {
	return { kind, scope, retryable: retryable === true, cooldownMs, cooldownLevel, rule };
}

function selectedVerdict(selected, level, label) {
	if (!selected) return null;
	if (selected.backoff === true) {
		const next = Math.min(BACKOFF_MAX_LEVEL, Math.max(0, level) + 1);
		return verdictOf(selected.kind, selected.scope, {
			retryable: true,
			cooldownMs: backoffFor(next),
			cooldownLevel: next,
			rule: label,
		});
	}
	return verdictOf(selected.kind, selected.scope, {
		retryable: selected.retryable,
		cooldownMs: selected.cooldownMs,
		rule: label,
	});
}

function bodyTextOf(value) {
	if (value == null) return "";
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

function failureCodes(code, body) {
	let parsed = body;
	while (typeof parsed === "string") {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			break;
		}
	}
	const candidates = [code];
	if (parsed !== null && typeof parsed === "object") {
		candidates.push(parsed.code, parsed.type);
		if (parsed.error !== null && typeof parsed.error === "object" && !Array.isArray(parsed.error)) {
			candidates.push(parsed.error.code, parsed.error.type);
		}
	}
	const codes = new Set();
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim()) codes.add(candidate.trim().toLowerCase());
	}
	return [...codes];
}

/** Pure: pull `{ code, message }` out of a JSON or SSE error payload, failing
 *  open to `{}` on plain text or malformed envelopes. */
export function extractFailureFields(bodyText) {
	if (typeof bodyText !== "string") return {};
	let text = bodyText.trim();
	if (!text) return {};
	// Unwrap the first SSE `data:` frame when an upstream emits an error inside a stream.
	for (const line of text.split(/\r?\n/)) {
		if (line.startsWith("data:")) {
			const payload = line.slice(5).trim();
			if (payload && payload !== "[DONE]") {
				text = payload;
				break;
			}
		}
	}
	try {
		const parsed = JSON.parse(text);
		if (!parsed || typeof parsed !== "object") return {};
		const err = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error) ? parsed.error : parsed;
		const code = typeof err.code === "string" && err.code.trim()
			? err.code.trim()
			: typeof err.type === "string" && err.type.trim()
				? err.type.trim()
				: undefined;
		const message = typeof err.message === "string" && err.message.trim() ? err.message.trim() : undefined;
		return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
	} catch {
		return {};
	}
}

/** Pure: classify an upstream failure into `{ kind, scope, retryable, cooldownMs,
 *  cooldownLevel, rule, status? }`. `rate_limit` honors the full `retryAfterMs`
 *  without the 30-minute provider cap (L3). */
export function classifyFailure({ status, code, message, body, retryAfterMs, backoffLevel = 0 } = {}) {
	const normalizedStatus = Number.isInteger(status)
		? status
		: typeof status === "string" && /^\d{1,3}$/.test(status.trim())
			? Number(status)
			: undefined;
	const level = Number.isFinite(backoffLevel) ? Math.max(0, Math.floor(backoffLevel)) : 0;
	const text = [bodyTextOf(message), typeof code === "string" ? code : "", bodyTextOf(body)]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
	const codes = failureCodes(code, body);

	let verdict = null;
	if (
		codes.some((c) => CONTEXT_WINDOW_CODES.includes(c)) ||
		CONTEXT_WINDOW_MARKERS.some((marker) => text.includes(marker))
	) {
		verdict = verdictOf("context_window", "request", { rule: "context-window" });
	}
	if (!verdict) {
		for (const rule of TEXT_RULES) {
			if (text.includes(rule.text)) {
				verdict = selectedVerdict(rule, level, `text:${rule.text}`);
				break;
			}
		}
	}
	if (!verdict) {
		for (const c of codes) {
			if (Object.hasOwn(CODE_VERDICTS, c)) {
				verdict = selectedVerdict(CODE_VERDICTS[c], level, `code:${c}`);
				break;
			}
		}
	}
	if (!verdict && normalizedStatus !== undefined) {
		verdict = selectedVerdict(STATUS_RULES.get(normalizedStatus), level, `status:${normalizedStatus}`);
	}
	if (!verdict) {
		for (const rule of MARKER_RULES) {
			if (text.includes(rule.marker)) {
				verdict = selectedVerdict(rule, level, `marker:${rule.marker}`);
				break;
			}
		}
	}
	if (!verdict && normalizedStatus !== undefined) {
		const label = `status:${normalizedStatus}`;
		if (normalizedStatus === 408 || normalizedStatus === 425 || (normalizedStatus >= 500 && normalizedStatus <= 599)) {
			const kind = normalizedStatus === 408 ? "timeout" : OVERLOAD_STATUSES.has(normalizedStatus) ? "overloaded" : "upstream";
			verdict = verdictOf(kind, "transient", { retryable: true, cooldownMs: TRANSIENT_COOLDOWN_MS, rule: label });
		} else if (normalizedStatus >= 400 && normalizedStatus < 500) {
			verdict = verdictOf("invalid_request", "request", { rule: label });
		}
	}
	if (!verdict) {
		verdict = verdictOf("unknown", "transient", { retryable: true, cooldownMs: TRANSIENT_COOLDOWN_MS, rule: "transient" });
	}

	if (Number.isFinite(retryAfterMs) && Math.trunc(retryAfterMs) > 0 && verdict.retryable && verdict.cooldownMs > 0) {
		const rawMs = Math.trunc(retryAfterMs);
		verdict.cooldownMs = verdict.kind === "rate_limit" ? rawMs : Math.min(rawMs, MAX_PROVIDER_COOLDOWN_MS);
		verdict.rule += "+provider-reset";
	}
	if (normalizedStatus !== undefined) verdict.status = normalizedStatus;
	return verdict;
}

/** Pure: classify a thrown runtime/fetch/stream error using `classifyFailure`. */
export function classifyThrownError(err, clientGone = false) {
	const rawCode = err && typeof err.failureCode === "string"
		? err.failureCode
		: err && typeof err.code === "string"
			? err.code
			: undefined;
	const msg = err && err.message ? String(err.message) : String(err ?? "");
	let code = rawCode;
	if (!code) {
		const name = err && err.name ? String(err.name) : "";
		if (clientGone || (name === "AbortError" && clientGone)) code = "aborted";
		else if (name === "TimeoutError" || /timed out|timeout/i.test(msg)) code = "timeout";
		else if (isNetworkError(err)) code = "transport";
	}
	return classifyFailure({ code, message: msg });
}

let lastFailure = undefined;

/** T4: how many MIME checks failed open because the catalog read expired.
 *
 *  An expired check and a per-model refusal both leave the client with the same
 *  thing - an answer that is not what it asked for - and only the refusal was
 *  ever recorded. A log line alone does not fix that for a consumer that reads
 *  relay state instead of log files, so the number is published on `/health`
 *  and mirrored into `warpStateForTests`. A sustained catalog stall then reads
 *  as a counter climbing, not as a mystery. */
let imageMimeChecksExpired = 0;

/** Pure: the cause the relay can actually justify when the gate answers 429.
 *
 *  The vendor returns `FreeUsageLimitError` for four unrelated conditions: an
 *  unknown session id, a contract violation, a non-streaming request, and a real
 *  daily quota. `retry-after` is identical for all of them — measured 2026-11-12,
 *  an id the registry never issued carried the same 00:00-UTC window as an
 *  exhausted quota — so a 429 on its own confirms nothing.
 *
 *  Measured 2026-11-27 against the live gate, so the list of "contract
 *  violations" cannot grow into folklore:
 *  - `stream: false` is refused; `stream: true` is accepted. This is the one
 *    condition the relay could produce on its own, which is why `forward()` pins
 *    `stream: true` on every outbound body.
 *  - a tool named `read` must be declared: an empty or absent array is refused,
 *    and `shell` alone does not stand in for it.
 *  - the user-agent, the `x-opencode-project` header and the `<env>` contents
 *    decide nothing. A stock `opencode/1.19.3 ai-sdk/...` agent answered 200, and
 *    so did the literal official tool contracts — the placeholder `read` this
 *    relay injects is enough.
 *
 *  Ranked by the evidence the relay holds, never by the vendor's label:
 *  - the local egress is parked after burning its own quota: that IS the answer,
 *    and reporting "undetermined" while the relay has already parked the exit
 *    hides the one fact it knows for certain.
 *  - two consecutive warp 429s: the exit is not the variable, so rotating is
 *    not the answer; the id or the contract is.
 *  - an id the relay could not vouch for (`env`, `config`): suspect, because a
 *    stale or fabricated `ses_` id fails exactly like a spent quota.
 *  - otherwise: undetermined. One rotation separates quota from the rest, and
 *    reporting "quota" before it is the false negative that cost this project
 *    five chained diagnoses. */
export function classifyGate429({ sessionSource, warp429Streak = 0, parkedSeconds = 0 } = {}) {
	if (parkedSeconds > 0) {
		return {
			cause: "egress_parked",
			detail: `the local egress spent its own free quota and stays parked for another ${parkedSeconds}s: route through warp or wait, and stop suspecting the id`,
		};
	}
	if (warp429Streak >= 2) {
		return {
			cause: "not_egress",
			detail:
				"two warp 429s in a row: the exit is not the variable, so check the session id or the request contract",
		};
	}
	if (sessionSource === "env" || sessionSource === "config") {
		return {
			cause: "session_suspect",
			detail:
				"the session id was not issued by the local server, and a stale or fabricated one fails exactly like a spent quota",
		};
	}
	return {
		cause: "undetermined",
		detail:
			"quota, session id or contract: rotate once to separate quota from the rest, and do not report quota before that",
	};
}

/** Pure: rotate on the first warp 429 of a burst. S12 removed the cool-down,
 *  so there is nothing left to skip on: a second 429 is a second signal, and
 *  the rotation is guarded by single-flight, not by a clock. */
export function needsWarpRecycle(streak) {
	return streak > 0;
}

let warp429Streak = 0;
let warpRecycles = 0;
let warpResends = 0;
let warpRecycleInFlight = false;
let warpRecycleUnavailableWarned = false;
let warpSwapInFlight = false;
let warpSwaps = 0;
// S23: the ladder has to be visible, or a rung that quietly spends enrollments
// looks exactly like a request that worked. `warpCrossExitAttempts` counts the
// round-1 attempts made on an exit other than the one that already refused (the
// free rung, which costs no enrollment) and `warpTerminal429s` counts the
// requests that ended with a 429 delivered to the client after the ladder ran.
// Round 2's rotations/spends are already published: `warpRecycles` and
// `warpSwaps`.
let warpCrossExitAttempts = 0;
let warpTerminal429s = 0;
// The proxy answered that it has no /swap at all — an older binary, or one
// running the WireGuard stack, where the route is a 501. Nothing about the exit
// is wrong in that case, so retrying would be a routine for the life of the
// process: the ladder steps aside once and stays aside.
let warpSwapUnsupported = false;
let warpSwapUnsupportedWarned = false;
// Two stranded swaps in a row are not one exit having a bad day: the pool is not
// coming back on its own, so the ladder stops attempting targeted swaps for the
// rest of the process. A swap that does settle proves the pool can still
// replace what the ladder drains, so the streak starts over.
let warpSwapStrandedStreak = 0;
// S14: how many usable exits the pool had when the last accepted swap went out,
// judged on the NEXT ladder run and never inline. A real drain takes up to 120s
// (measured `20:37:18` asked -> `20:39:18` drained), so no wait inside the
// request can conclude that the drained exit did not come back; only the next
// look can. The measurement is a COUNT, never an identity: a re-enrolment
// publishes a NEW id (E7), so the absence of the drained id is no evidence of
// anything and would call every successful swap a stranding. `undefined` means
// "no swap to judge", which is also the state a verdict leaves behind.
let warpSwapPoolBefore = undefined;
// Test-only mirror of `RELAY_WARP_SWAP`, which is read once at load.
let warpSwapEnabledOverride = true;
// The exit the relay believes its own tunnel rides on, learned from the
// proxy's `served` counter. `undefined` means "unknown", and unknown is a
// decision on its own: the ladder does not rotate without a target.
let tunnelExit = undefined;
// S16/S17: when the LOCAL egress gets a 429, that IP spent its day. The header
// says when it resets, so local stops being offered first until then. This is
// the fast path a request reads; the ledger file carries the same park across a
// restart, so a fresh process does not offer the burnt IP again (S10).
let localParkedUntil = 0;

// How many responses we are DELIVERING right now over the warp tunnel — not how
// many requests are in flight. The distinction is the whole point: a rotation
// replaces the exit, and that kills every stream multiplexed over it. A response
// we already hold has passed the gate and will complete on its own, so it is
// worth protecting. A request still waiting for headers on a burnt IP will get
// its own 429 no matter what we do, so waiting for that one buys nothing.
// Counting ours is also the only honest source: the proxy publishes
// `streams=N`, but it lags (it reports 1 on an idle bridge).
let deliveringWarpStreams = 0;

/** The valve on the drain wait, and it is a valve, not a budget. The wait itself
 *  has no clock: a peer that takes 40s to finish gets its 40s. This only exists
 *  so a stream that hangs forever cannot trap the request that ate the 429 — Pi
 *  gives up at 5 minutes, so 2 of them is already past the point of no return
 *  and well short of losing both turns. */
const DRAIN_VALVE_MS = 120_000;

// ---------------------------------------------------------------------------
// Ladder budget (odd/tasks/ladder-refill.md, S1)
// ---------------------------------------------------------------------------
//
// The client pays for the pool's recovery only up to a deadline. Two numbers,
// never conflated:
//
//   - MEASURED: how long this request has been running. The clock is monotonic
//     and starts at `received`, so "how much have we spent" is a fact.
//   - ESTIMATED: how long the NEXT round will take. It cannot be known in
//     advance (a recycle is ~4s typical, 10s at the POST timeout), so it only
//     decides whether another round may START. It never decides when we stop.
//
// What keeps an optimistic estimate harmless is the cut: every await inside a
// round is bounded by `AbortSignal.timeout(usable)` and the drain valve is
// `min(valve, usable)`. A round that overruns dies at the deadline and the
// refusal already in hand is delivered. Worst case is a spent enrollment, never
// a request without an answer.

/** The tag a value has to pass to be a usable budget: a positive integer. */
function positiveIntFromEnv(raw, fallback) {
	const n = Number.parseInt(String(raw ?? "").trim(), 10);
	return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Ceiling on the whole ladder for one request. Pi configures no provider
 *  timeout from this extension, so the default is deliberately conservative.
 *  `RELAY_LADDER_BUDGET_MS` is the knob; unset, garbage or zero keep it. */
export const LADDER_BUDGET_MS = positiveIntFromEnv(process.env.RELAY_LADDER_BUDGET_MS, 25_000);

/** Time kept back for the terminal attempt and its delivery. Delivery alone is
 *  milliseconds (the refusal is already in memory), but the terminal attempt is
 *  a real request, so the reserve covers that. */
export const LADDER_RESERVE_MS = positiveIntFromEnv(process.env.RELAY_LADDER_RESERVE_MS, 8_000);

/** First guess for one round: recycle (~4s measured) plus the pool re-read. It
 *  is replaced by the request's own measurements after the first round. */
export const LADDER_ROUND_MS = positiveIntFromEnv(process.env.RELAY_LADDER_ROUND_MS, 6_000);

// S3 (ladder-refill): the scarce resource under a 429 storm is the enrollment,
// not the second. A rotation re-enrols the whole pool, so a time budget alone
// would let a request with cheap rounds re-enrol the pool over and over. This
// window caps re-enrollments per sliding window and is shared by the request's
// own rounds and by the background refill: one number, one place.
export const REFILL_MAX = positiveIntFromEnv(process.env.RELAY_REFILL_MAX, 3);
export const REFILL_WINDOW_MS = positiveIntFromEnv(process.env.RELAY_REFILL_WINDOW_MS, 600_000);
let enrollmentStamps = [];

function pruneEnrollmentStamps(now) {
	const kept = enrollmentStamps.filter((stamp) => now - stamp < REFILL_WINDOW_MS);
	if (kept.length !== enrollmentStamps.length) enrollmentStamps = kept;
	return enrollmentStamps;
}

/** How many re-enrollments happened inside the current window. */
export function enrollmentsInWindow(now = Date.now()) {
	return pruneEnrollmentStamps(now).length;
}

/** Whether another rotation may re-enroll the pool right now. Asking never enrols. */
export function enrollmentWindowOpen(now = Date.now()) {
	return enrollmentsInWindow(now) < REFILL_MAX;
}

/** Count one confirmed re-enrollment and return the window's new total. */
export function recordEnrollment(now = Date.now()) {
	pruneEnrollmentStamps(now).push(now);
	return enrollmentStamps.length;
}

/** Pure: may another round start? `usable` is what the budget still allows once
 *  the reserve is set aside. A round that would end past the deadline is not
 *  started, because the answer we already have must still be delivered. */
export function nextRoundFits(usableMs, estimateMs = LADDER_ROUND_MS) {
	if (!Number.isFinite(usableMs) || !Number.isFinite(estimateMs)) return false;
	if (estimateMs <= 0) return usableMs > 0;
	return usableMs >= estimateMs;
}

/** The budget of one request: elapsed is measured, the round cost is estimated
 *  and self-calibrating. `observe` feeds each finished round back in, so after
 *  the first round the estimate is this machine's own number instead of ours. */
export function createLadderClock({
	monotonicNow = () => performance.now(),
	startedAt,
	budgetMs = LADDER_BUDGET_MS,
	reserveMs = LADDER_RESERVE_MS,
	estimateMs = LADDER_ROUND_MS,
} = {}) {
	const origin = Number.isFinite(startedAt) ? startedAt : monotonicNow();
	let estimate = estimateMs;
	const elapsedMs = () => Math.max(0, monotonicNow() - origin);
	const remainingMs = () => Math.max(0, budgetMs - elapsedMs());
	// What a round may spend: everything but the reserve for the answer we hold.
	const usableMs = () => Math.max(0, remainingMs() - reserveMs);
	return {
		budgetMs,
		reserveMs,
		elapsedMs,
		remainingMs,
		usableMs,
		get estimateMs() {
			return estimate;
		},
		/** Replace the guess with a measurement, smoothed so one slow round does
		 *  not make the ladder refuse a round that would have fit. */
		observe(actualMs) {
			if (!Number.isFinite(actualMs) || actualMs <= 0) return estimate;
			estimate = Math.round(estimate === 0 ? actualMs : estimate * 0.5 + actualMs * 0.5);
			return estimate;
		},
		/** May another round start now, under the current estimate? */
		mayStartRound() {
			return nextRoundFits(usableMs(), estimate);
		},
		/** The drain valve this request may use: never past the deadline. */
		drainValveMs() {
			return Math.max(0, Math.min(drainValveMs, usableMs()));
		},
	};
}

const DRAIN_POLL_MS = 50;
let drainValveMs = DRAIN_VALVE_MS;

// Test-only (see the hooks section below): the budget the next request's clock
// is built from. `undefined` means the configured defaults; production never
// writes it, and `resetWarpStateForTests` clears it.
let ladderBudgetForTests;
// The last time the ladder actually ran, so /health can answer "what did it do?"
// without a log file. Written at the end of every ladder run, in and out of
// the refill loop.
let lastLadder;
export function lastLadderForTests() {
	return lastLadder;
}

// ---------------------------------------------------------------------------
// Quota ledger, keyed by egress IP (S5, S10, S12)
// ---------------------------------------------------------------------------
//
// A gate 429 means one egress IP spent its day, and the reset it carries is an
// absolute moment. Remembering that per IP — not per exit, not per session — is
// what lets two live WARP exits take turns instead of burning the same quota
// twice, and it has to survive a restart: a fresh process that forgot the park
// spends its first request on an IP the gate already refused (S10).
//
// The file is keyed by the egress IP. `prefix64` is derived here, from the
// address, and never asked of the proxy, which has no /64 notion on the MASQUE
// pool (S5, S13). The local egress has no IP of its own, so it is remembered
// under its own name.

/** The only ledger version this module reads or writes. Any other version is
 *  not ours to interpret, so the file degrades to empty instead of half-reading. */
export const QUOTA_LEDGER_VERSION = 1;
/** At most N models may be parked on one egress IP at once. A park is a guard,
 *  not a tombstone: when the quota is full, the model whose deadline is nearest
 *  (soonest to expire) is evicted so the ledger cannot grow without bound through
 *  a single address (R1-002 / R4-003). */
export const MAX_PARKED_MODELS_PER_IP = 5;

/** The ledger key of the local egress. It has no egress IP, and the park it
 *  carries is exactly the one S10 keeps across restarts. */
export const LOCAL_EGRESS_KEY = "local";

const IPV4_LITERAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** The four octets of an IPv4 literal, or `undefined`. Octets are read as
 *  numbers, so a leading zero cannot make two spellings of one address. */
function ipv4Quads(text) {
	const match = IPV4_LITERAL.exec(text);
	if (!match) return undefined;
	const quads = match.slice(1).map((part) => Number.parseInt(part, 10));
	return quads.every((quad) => quad >= 0 && quad <= 255) ? quads : undefined;
}

/** One half of an IPv6 literal, as its 16-bit groups. A trailing dotted quad is
 *  an IPv4-mapped address and counts as the last two groups. */
function ipv6Half(text) {
	if (text === "") return [];
	const groups = text.split(":");
	const halves = [];
	for (let index = 0; index < groups.length; index += 1) {
		const group = groups[index];
		if (group.includes(".")) {
			if (index !== groups.length - 1) return undefined;
			const quads = ipv4Quads(group);
			if (!quads) return undefined;
			halves.push((quads[0] << 8) | quads[1], (quads[2] << 8) | quads[3]);
			continue;
		}
		if (!/^[0-9a-f]{1,4}$/i.test(group)) return undefined;
		halves.push(Number.parseInt(group, 16));
	}
	return halves;
}

/** The eight 16-bit groups of an IPv6 literal, or `undefined`. `::` stands for
 *  the run of zero groups that fills the address to eight, and it may appear
 *  once: twice is not an address. */
function ipv6Groups(text) {
	if (!text.includes(":")) return undefined;
	const halves = text.split("::");
	if (halves.length > 2) return undefined;
	const head = ipv6Half(halves[0]);
	if (!head) return undefined;
	if (halves.length === 1) return head.length === 8 ? head : undefined;
	const tail = ipv6Half(halves[1]);
	if (!tail) return undefined;
	const fill = 8 - head.length - tail.length;
	if (fill < 1) return undefined;
	return [...head, ...new Array(fill).fill(0), ...tail];
}

/** The canonical spelling of an IPv6 address: lowercase, no leading zeros, and
 *  the longest run of zero groups compressed to `::` (RFC 5952). One address
 *  must not become two ledger keys. */
function formatIpv6(groups) {
	let start = -1;
	let length = 0;
	for (let index = 0; index < groups.length; ) {
		if (groups[index] !== 0) {
			index += 1;
			continue;
		}
		let end = index;
		while (end < groups.length && groups[end] === 0) end += 1;
		if (end - index > length) {
			start = index;
			length = end - index;
		}
		index = end;
	}
	const hex = groups.map((group) => group.toString(16));
	if (length < 2) return hex.join(":");
	return `${hex.slice(0, start).join(":")}::${hex.slice(start + length).join(":")}`;
}

/** Pure: the ledger key for one egress. A plausible IPv4/IPv6 literal normalises
 *  to one stable spelling; anything else — a hostname, a pool label, garbage —
 *  has no key, because a key nothing can match later is worse than no entry. */
export function quotaEgressKey(ip) {
	// T4: the same address can arrive bracketed, with a zone id, in any case, or
	// IPv4-mapped (`::ffff:a.b.c.d`, `::ffff:0a00:0001`). All spellings must land
	// on one key or a burnt address hides behind another spelling of itself.
	const text =
		typeof ip === "string"
			? ip
					.trim()
					.replace(/%[^%]*$/, "")
					.trim()
					.replace(/^\[|\]$/g, "")
					.toLowerCase()
			: "";
	if (!text) return undefined;
	const quads = ipv4Quads(text);
	if (quads) return quads.join(".");
	const groups = ipv6Groups(text);
	if (!groups) return undefined;
	if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
		return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
	}
	return formatIpv6(groups);
}

/** Pure: the /64 an egress sits in, derived from its address (S5, S13). IPv4 has
 *  no /64, so its literal comes back unchanged; an address that is not an
 *  address has no prefix at all. The proxy is never asked: the MASQUE pool has
 *  no /64 to report. */
export function quotaPrefix64(ip) {
	const key = quotaEgressKey(ip);
	if (!key) return undefined;
	if (ipv4Quads(key)) return key;
	const prefix = ipv6Groups(key)
		.slice(0, 4)
		.map((group) => group.toString(16).padStart(4, "0"));
	return `${prefix.join(":")}::/64`;
}

function emptyQuotaLedger() {
	return { version: QUOTA_LEDGER_VERSION, egresses: {} };
}

function normalizeParkedByModel(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const out = {};
	for (const [model, until] of Object.entries(value)) {
		const name = typeof model === "string" && model.trim() ? model.trim() : "";
		if (name && typeof until === "number" && Number.isFinite(until)) out[name] = until;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** One entry in the shape the file carries. An entry without a numeric
 *  `parked_until` and without a per-model park cannot be judged against a
 *  clock, so it is dropped: a park nobody can compare is not a park. */
function normalizeQuotaEntry(entry) {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const parkedByModel = normalizeParkedByModel(entry.parked_by_model);
	const hasGlobal = typeof entry.parked_until === "number" && Number.isFinite(entry.parked_until);
	if (!hasGlobal && !parkedByModel) return undefined;
	const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
	const time = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
	const normalized = {
		prefix64: text(entry.prefix64),
		exit_id: text(entry.exit_id),
		parked_until: hasGlobal ? entry.parked_until : 0,
		observed_at: time(entry.observed_at),
		reason: text(entry.reason),
		hits: Number.isInteger(entry.hits) && entry.hits > 0 ? entry.hits : 1,
	};
	if (parkedByModel) normalized.parked_by_model = parkedByModel;
	const localIp = text(entry.local_ip);
	if (localIp) normalized.local_ip = localIp;
	return normalized;
}

/** Pure: the ledger a file holds. Every way a file can be wrong — malformed
 *  JSON, not an object, another version, an `egresses` that is not an object —
 *  reads as the empty ledger, and nothing here ever throws: the ledger is a cache
 *  of what the gate refused, and losing it must not fail a request. */
export function parseQuotaLedger(text) {
	let parsed;
	try {
		parsed = JSON.parse(typeof text === "string" ? text : "");
	} catch {
		return emptyQuotaLedger();
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyQuotaLedger();
	if (parsed.version !== QUOTA_LEDGER_VERSION) return emptyQuotaLedger();
	const source = parsed.egresses;
	if (!source || typeof source !== "object" || Array.isArray(source)) return emptyQuotaLedger();
	const egresses = {};
	for (const [key, entry] of Object.entries(source)) {
		const normalized = normalizeQuotaEntry(entry);
		if (normalized) egresses[key] = normalized;
	}
	return { version: QUOTA_LEDGER_VERSION, egresses };
}

/** Pure: the file's text. Keys are sorted, so two runs over the same ledger
 *  write the same bytes and a rewrite stays reviewable. */
export function serializeQuotaLedger(ledger) {
	const source = ledger && typeof ledger === "object" && ledger.egresses ? ledger.egresses : {};
	const sorted = {};
	for (const key of Object.keys(source).sort()) sorted[key] = source[key];
	return `${JSON.stringify({ version: QUOTA_LEDGER_VERSION, egresses: sorted })}\n`;
}

/** Pure: the key an egress is remembered under. The local egress is the one
 *  egress with no IP, so it is the one key that is not an address. */
function ledgerKeyFor(ip) {
	const text = typeof ip === "string" ? ip.trim().toLowerCase() : "";
	if (text === LOCAL_EGRESS_KEY) return LOCAL_EGRESS_KEY;
	return quotaEgressKey(ip);
}

/** Pure: the ledger with one park upserted, never a mutation of the input.
 *  `hits` counts how often the same egress was parked, so a repeated 429 on one
 *  address reads as a history instead of a single last value. An egress whose
 *  key cannot be derived parks nothing: without a key there is nothing a later
 *  request could match.
 *
 *  When `model` is given the park is scoped to (address, model): only that model
 *  is kept off this address, and the global `parked_until` is left untouched so
 *  other models can still use it. Without a model the park is global, as before. */
export function parkQuotaEgress(
	ledger,
	{ ip, exitId, parkedUntil, reason, now = Date.now(), model, localIp } = {},
) {
	const key = ledgerKeyFor(ip);
	if (!key) return ledger;
	if (typeof parkedUntil !== "number" || !Number.isFinite(parkedUntil)) return ledger;
	const egresses = { ...(ledger && typeof ledger.egresses === "object" && ledger.egresses ? ledger.egresses : {}) };
	const previous = egresses[key];
	const modelName = typeof model === "string" && model.trim() ? model.trim() : "";
	const previousModelParks = normalizeParkedByModel(previous?.parked_by_model);
	const nextModelParks = previousModelParks ? { ...previousModelParks } : undefined;
	// Only-extend (S2): a park may move a deadline later, never earlier. A short
	// fallback park landing on top of a long daily-quota park would otherwise tell
	// the relay the egress comes back in seconds, and it would spend a request
	// finding out the truth — then park it again. The write is still history, so
	// `hits` always counts even when the deadline does not move.
	const previousUntil = Number.isFinite(previous?.parked_until) ? previous.parked_until : undefined;
	let globalUntil = previousUntil;
	let keep = false;
	if (modelName) {
		const prevModelUntil = nextModelParks ? nextModelParks[modelName] : undefined;
		const keepModel = prevModelUntil !== undefined && prevModelUntil > parkedUntil;
		let modelParks = nextModelParks ? { ...nextModelParks } : {};
		// Quota: at most MAX_PARKED_MODELS_PER_IP models per IP. Evict the one whose
		// deadline is nearest (soonest to expire) before adding a new one, so the
		// ledger cannot grow without bound through a single address (R1-002 / R4-003).
		if (!keepModel && !modelParks[modelName] && Object.keys(modelParks).length >= MAX_PARKED_MODELS_PER_IP) {
			let evictModel;
			let evictUntil;
			for (const [m, until] of Object.entries(modelParks)) {
				if (evictUntil === undefined || until < evictUntil) {
					evictModel = m;
					evictUntil = until;
				}
			}
			if (evictModel !== undefined) delete modelParks[evictModel];
		}
		modelParks[modelName] = keepModel ? prevModelUntil : parkedUntil;
		egresses[key] = {
			prefix64: quotaPrefix64(key),
			exit_id:
				typeof exitId === "string" && exitId.trim()
					? exitId.trim()
					: previous?.exit_id,
			parked_until: typeof globalUntil === "number" ? globalUntil : 0,
			observed_at: now,
			reason:
				typeof reason === "string" && reason
					? reason
					: previous?.reason,
			hits: (Number.isInteger(previous?.hits) && previous.hits > 0 ? previous.hits : 0) + 1,
			parked_by_model: modelParks,
		};
		const recordedLocalIp =
			typeof localIp === "string" && localIp.trim() ? localIp.trim() : previous?.local_ip;
		if (recordedLocalIp) egresses[key].local_ip = recordedLocalIp;
		return { version: QUOTA_LEDGER_VERSION, egresses };
	}
	keep = previousUntil !== undefined && previousUntil > parkedUntil;
	globalUntil = keep ? previousUntil : parkedUntil;
	const entry = {
		prefix64: quotaPrefix64(key),
		exit_id: keep
			? previous?.exit_id
			: typeof exitId === "string" && exitId.trim()
				? exitId.trim()
				: undefined,
		parked_until: globalUntil,
		observed_at: now,
		reason: keep ? previous?.reason : typeof reason === "string" && reason ? reason : undefined,
		hits: (Number.isInteger(previous?.hits) && previous.hits > 0 ? previous.hits : 0) + 1,
	};
	if (nextModelParks) entry.parked_by_model = nextModelParks;
	const recordedLocalIp =
		typeof localIp === "string" && localIp.trim() ? localIp.trim() : previous?.local_ip;
	if (recordedLocalIp) entry.local_ip = recordedLocalIp;
	egresses[key] = entry;
	return { version: QUOTA_LEDGER_VERSION, egresses };
}

/** Pure: the ledger without the parks that already expired. Expiry is a clock
 *  comparison, not a deletion event, so pruning only ever rewrites the file the
 *  next write was going to write anyway. A model-specific park keeps the entry
 *  alive until every parked model has also expired. */
export function pruneQuotaLedger(ledger, now = Date.now()) {
	const source = ledger && typeof ledger.egresses === "object" && ledger.egresses ? ledger.egresses : {};
	const egresses = {};
	for (const [key, entry] of Object.entries(source)) {
		const normalized = normalizeQuotaEntry(entry);
		if (!normalized) continue;
		const modelParks = normalized.parked_by_model ? { ...normalized.parked_by_model } : undefined;
		if (modelParks) {
			for (const [model, until] of Object.entries(modelParks)) {
				if (!(typeof until === "number" && until > now)) delete modelParks[model];
			}
		}
		const activeModelParks =
			modelParks && Object.keys(modelParks).length > 0 ? modelParks : undefined;
		const globalActive = typeof normalized.parked_until === "number" && normalized.parked_until > now;
		if (!globalActive && !activeModelParks) continue;
		const kept = { ...normalized, parked_until: globalActive ? normalized.parked_until : 0 };
		if (activeModelParks) kept.parked_by_model = activeModelParks;
		else delete kept.parked_by_model;
		egresses[key] = kept;
	}
	return { version: QUOTA_LEDGER_VERSION, egresses };
}

/** Pure: is this egress parked right now? An address that cannot be keyed is
 *  never parked, and the local egress is asked about by its own key. */
export function isEgressParked(ledger, ip, now = Date.now(), model) {
	const key = ledgerKeyFor(ip);
	const entry = key && ledger && ledger.egresses ? ledger.egresses[key] : undefined;
	if (!entry) return false;
	if (typeof entry.parked_until === "number" && entry.parked_until > now) return true;
	const modelName = typeof model === "string" && model.trim() ? model.trim() : "";
	if (!modelName) return false;
	const byModel = entry.parked_by_model;
	const until = byModel && typeof byModel === "object" ? byModel[modelName] : undefined;
	return typeof until === "number" && Number.isFinite(until) && until > now;
}

/** T2: a fresh exit id is not a fresh egress. The proxy can re-enroll into the
 *  very address (or /64) that just burnt its day — the pool would look
 *  replaced while the next request rides a burnt egress again. Unknown on the
 *  fresh side is never a rejection; the proxy knows only connection health and
 *  is never told about quota, the comparison happens here in the relay. */
export function freshExitRejection({ previousIp, freshIp, ledger, now = Date.now() } = {}) {
	const freshKey = quotaEgressKey(freshIp);
	if (!freshKey) return undefined;
	const previousKey = quotaEgressKey(previousIp);
	if (previousKey && previousKey === freshKey) return "same_ip";
	const prefix = quotaPrefix64(freshKey);
	const egresses = ledger && ledger.egresses ? ledger.egresses : {};
	const parked = (entry) => {
		if (!entry) return false;
		if (typeof entry.parked_until === "number" && entry.parked_until > now) return true;
		const byModel = entry.parked_by_model;
		return Boolean(
			byModel &&
				typeof byModel === "object" &&
				Object.values(byModel).some((until) => typeof until === "number" && until > now),
		);
	};
	if (parked(egresses[freshKey])) return "prefix_burned";
	for (const [key, entry] of Object.entries(egresses)) {
		if (!parked(entry)) continue;
		if (quotaEgressKey(key) === freshKey) return "prefix_burned";
		if (prefix && entry.prefix64 === prefix) return "prefix_burned";
	}
	return undefined;
}

/** Pure: the moment the nearest park ends, or 0 when nothing is parked. It is
 *  the one number that says how long waiting beats rotating (S9). */
export function nearestQuotaReset(ledger, now = Date.now()) {
	let nearest = 0;
	for (const entry of Object.values(ledger && ledger.egresses ? ledger.egresses : {})) {
		const until = entry && typeof entry.parked_until === "number" ? entry.parked_until : 0;
		if (until > now && (nearest === 0 || until < nearest)) nearest = until;
		const byModel = entry && entry.parked_by_model;
		if (byModel && typeof byModel === "object") {
			for (const modelUntil of Object.values(byModel)) {
				if (typeof modelUntil === "number" && modelUntil > now && (nearest === 0 || modelUntil < nearest))
					nearest = modelUntil;
			}
		}
	}
	return nearest;
}

/** Pure: does this ledger hold at least one park that is still live? It is the
 *  precondition of the in-request refill loop (S5): without a burnt address
 *  parked in advance there is nothing the loop could save, so the ladder keeps
 *  exactly the shape it had before that loop existed (L1, "solo si estan
 *  parquedas de antemano"). */
export function hasLiveQuotaPark(ledger, now = Date.now()) {
	return nearestQuotaReset(ledger, now) > 0;
}

/** D10: the variable the clash message tells you to set is the variable the
 *  relay actually reads. `PI_FREE_BRIDGE_RELAY_PORT` was named in the advice
 *  while only `PORT` was ever read, so following the advice changed nothing.
 *  `PORT` stays supported for the existing spawn path. */
export function resolveListenPort(env = process.env) {
	const raw = env.PI_FREE_BRIDGE_RELAY_PORT ?? env.PORT ?? "";
	return Number.parseInt(String(raw).trim(), 10);
}

/** Pure: what `/health` publishes about the ledger. `nearestResetInMs` is a
 *  remaining window, like `localParkedForMs`, because that is the number a human
 *  reads; 0 means nothing is parked (S12).
 *
 *  D14: a park is a guard, not a tombstone. A restart hands the pool new egress
 *  addresses, so an entry can name an exit that is gone — but addresses are
 *  reused, so that entry still protects the address if it comes back, and it is
 *  never pruned. What the count alone cannot say is how many guards can fire
 *  against the pool as it stands, so `parkedLive` says exactly that. `null` when
 *  the pool did not answer, because not knowing is not the same as knowing there
 *  are none; an empty pool answers with 0. */
export function quotaLedgerHealth(ledger, exits, now = Date.now()) {
	const parkedEntries = Object.values(ledger && ledger.egresses ? ledger.egresses : {}).filter((entry) => {
		if (!entry || typeof entry !== "object") return false;
		if (typeof entry.parked_until === "number" && entry.parked_until > now) return true;
		const byModel = entry.parked_by_model;
		if (!byModel || typeof byModel !== "object") return false;
		return Object.values(byModel).some((until) => typeof until === "number" && until > now);
	});
	const reset = nearestQuotaReset(ledger, now);
	let parkedLive = null;
	if (Array.isArray(exits)) {
		const live = new Set(exits.map((exit) => exit && exit.id).filter(Boolean));
		parkedLive = parkedEntries.filter((entry) => live.has(entry.exit_id)).length;
	}
	return {
		parked: parkedEntries.length,
		parkedLive,
		nearestResetInMs: reset > 0 ? Math.max(0, reset - now) : 0,
	};
}

/** Pure: the proxy URL that names one exit. The credential is the only channel
 *  that survives CONNECT (measured, L5), and its username is the exit id with an
 *  empty password. Everything else about the URL survives byte for byte, and an
 *  id that is empty or carries anything outside `[A-Za-z0-9_-]` hands back the
 *  original string: an id the proxy cannot parse must never reach it (S3, L5). */
export function proxyUrlWithExit(proxyUrl, exitId) {
	const url = typeof proxyUrl === "string" ? proxyUrl.trim() : "";
	// No trimming: an id with whitespace in it is not a valid id to normalise into
	// one, it is an id the proxy cannot have issued.
	const id = typeof exitId === "string" ? exitId : "";
	if (!url || !/^[A-Za-z0-9_-]+$/.test(id)) return proxyUrl;
	const match = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)([\s\S]*)$/.exec(url);
	if (!match) return proxyUrl;
	try {
		new URL(url);
	} catch {
		return proxyUrl;
	}
	// The authority may already carry a userinfo; the exit id replaces it, since two
	// credentials on one CONNECT is not a thing.
	const hostport = match[2].slice(match[2].lastIndexOf("@") + 1);
	if (!hostport) return proxyUrl;
	return `${match[1]}${id}:@${hostport}${match[3]}`;
}

/** Pure: every exit of `entries` that may serve right now, in the order given —
 *  a name the proxy can spell, an address the ledger can key, and no live park
 *  over that address. This is the one place a park is honoured (S9), and the
 *  `parallel` rotation needs ALL of them, not only the first. */
export function cleanWarpExits(entries, ledger, now = Date.now(), model) {
	const clean = [];
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (!entry || typeof entry !== "object") continue;
		const id = typeof entry.id === "string" ? entry.id.trim() : "";
		if (!id) continue;
		// An exit with no address of its own cannot be proven clean, and a park on it
		// could not be matched later: it is skipped rather than guessed around.
		if (!ledgerKeyFor(entry.ip)) continue;
		if (isEgressParked(ledger, entry.ip, now, model)) continue;
		clean.push(entry);
	}
	return clean;
}

/** Pure: the first exit that is not parked, or `undefined` when every exit is
 *  parked or none carries an address the ledger can key. This is S9's rule —
 *  while a clean exit exists, rotating burns an enrollment for nothing — kept
 *  pure, so the caller decides what to do with the answer. */
export function chooseWarpExit(entries, ledger, now = Date.now(), model) {
	const [first] = cleanWarpExits(entries, ledger, now, model);
	return first === undefined ? undefined : first.id.trim();
}

/** The ledger file: `RELAY_QUOTA_PATH` when the operator set one, otherwise the
 *  agent directory Pi already uses for its own state. */
export function quotaLedgerPath(env = process.env) {
	const override = String(env.RELAY_QUOTA_PATH ?? "").trim();
	if (override) return override;
	return join(homeDir(), ".pi", "agent", "pi-free-bridge-quota.json");
}

// The ledger as this process knows it: read once at startup and replaced by
// every write, so answering a request never costs a disk read. `quotaLedgerFile`
// is resolved on first use and kept, so `/health` reports the path the writes
// actually land on.
let quotaLedger = emptyQuotaLedger();
let quotaLedgerFile;

function activeQuotaLedgerPath() {
	if (!quotaLedgerFile) quotaLedgerFile = quotaLedgerPath();
	return quotaLedgerFile;
}

/** Read the ledger from disk. A missing, unreadable or foreign file is the empty
 *  ledger: this is a cache of what the gate refused, and losing it must never
 *  fail a request. */
export function readQuotaLedger(path = activeQuotaLedgerPath()) {
	try {
		return parseQuotaLedger(readFileSync(path, "utf8"));
	} catch {
		return emptyQuotaLedger();
	}
}

/** Write the ledger atomically and prune it on the way out: an expired park is
 *  not worth carrying forward, and a write is the only moment the file is
 *  rewritten. Best-effort by contract — a full disk or a read-only home logs one
 *  line and returns, because it must never fail the turn that parked (S10). */
export function writeQuotaLedger(ledger, path = activeQuotaLedgerPath(), now = Date.now()) {
	const pruned = pruneQuotaLedger(ledger, now);
	try {
		mkdirSync(dirname(path), { recursive: true });
		const temp = `${path}.tmp`;
		writeFileSync(temp, serializeQuotaLedger(pruned));
		renameSync(temp, path);
	} catch (err) {
		const reason = err && err.message ? err.message : String(err);
		process.stderr.write(
			`pi-free-bridge relay: could not write the quota ledger (${reason}) — keeping it in memory\n`,
		);
	}
	return pruned;
}

/** Startup (S10): load the ledger, drop what already expired, and adopt the local
 *  park it carries. Without that last step a restart un-parks a burnt local IP
 *  and spends one request learning what the previous process already knew. */
export function loadQuotaLedgerAtStartup(path = activeQuotaLedgerPath(), now = Date.now()) {
	quotaLedgerFile = path;
	quotaLedger = pruneQuotaLedger(readQuotaLedger(path), now);
	const local = quotaLedger.egresses[LOCAL_EGRESS_KEY];
	if (local) {
		localParkedUntil = local.parked_until;
		const persistedIp = normalizeLocalIp(local.local_ip);
		if (persistedIp && !localIpObserved) {
			const at = Number.isFinite(local.observed_at) ? local.observed_at : now;
			localIpObserved = { ip: persistedIp, at };
		}
	}
	return quotaLedger;
}

/** Record one park in the ledger and persist it. The in-memory ledger is the
 *  answer requests read, and the file is what the next process reads back. */
function rememberQuotaPark({ ip, exitId, parkedUntil, reason, now = Date.now(), model }) {
	quotaLedger = writeQuotaLedger(
		parkQuotaEgress(quotaLedger, { ip, exitId, parkedUntil, reason, now, model }),
		activeQuotaLedgerPath(),
		now,
	);
	return quotaLedger;
}

// ---------------------------------------------------------------------------
// Rotation history (warp-adoption T3)
// ---------------------------------------------------------------------------
// The ledger answers "is this address burnt right now?". This file answers
// "what did the pool do, and how often did an address come back?": one record
// per rotation with the exit and egress before and after, how it ended, and the
// retry-after that caused it. It lives beside the ledger and survives restarts.
const ROTATION_HISTORY_VERSION = 1;
const ROTATION_HISTORY_MAX = 200;

/** The rotation history path: `RELAY_ROTATION_HISTORY_PATH` when set, else a
 *  sibling of the quota ledger, so operators find both where the ledger lives. */
export function rotationHistoryPath(env = process.env) {
	const override = String(env.RELAY_ROTATION_HISTORY_PATH ?? "").trim();
	if (override) return override;
	return join(dirname(quotaLedgerPath(env)), "pi-free-bridge-warp-rotations.json");
}

function emptyRotationHistory() {
	return { version: ROTATION_HISTORY_VERSION, rotations: [] };
}

/** Pure: the history a file holds. Malformed JSON, another version or a
 *  non-array read as empty, and nothing here throws. */
export function parseRotationHistory(text) {
	let parsed;
	try {
		parsed = JSON.parse(typeof text === "string" ? text : "");
	} catch {
		return emptyRotationHistory();
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyRotationHistory();
	if (parsed.version !== ROTATION_HISTORY_VERSION || !Array.isArray(parsed.rotations))
		return emptyRotationHistory();
	const rotations = parsed.rotations.filter(
		(entry) => entry && typeof entry === "object" && !Array.isArray(entry),
	);
	return { version: ROTATION_HISTORY_VERSION, rotations };
}

/** Pure: append one record and keep the newest `max`. */
export function appendRotationRecord(history, record, max = ROTATION_HISTORY_MAX) {
	const source = history && Array.isArray(history.rotations) ? history.rotations : [];
	return { version: ROTATION_HISTORY_VERSION, rotations: [...source, record].slice(-max) };
}

/** Pure: how often each egress address was rotated into (`ip_after`), keyed by
 *  the same canonical key the ledger uses. */
export function rotationIpUsage(history) {
	const usage = {};
	for (const entry of history && Array.isArray(history.rotations) ? history.rotations : []) {
		if (!entry || typeof entry !== "object") continue;
		const key = quotaEgressKey(entry.ip_after);
		if (!key) continue;
		const at = typeof entry.at === "number" ? entry.at : undefined;
		const current = usage[key] ?? { rotations: 0, last_at: undefined };
		current.rotations += 1;
		if (at !== undefined && (current.last_at === undefined || at > current.last_at)) current.last_at = at;
		usage[key] = current;
	}
	return usage;
}

// Test runs must never land their rotation history in the operator's HOME.
// `resetWarpStateForTests` turns isolation on and the first write creates a
// private temp directory; production leaves it off.
let rotationHistoryFile;
let rotationHistoryIsolated = false;

function activeRotationHistoryPath() {
	const override = String(process.env.RELAY_ROTATION_HISTORY_PATH ?? "").trim();
	if (override) return override;
	if (rotationHistoryIsolated) {
		if (!rotationHistoryFile) {
			rotationHistoryFile = join(mkdtempSync(join(tmpdir(), "pfb-rotations-")), "rotations.json");
		}
		return rotationHistoryFile;
	}
	return rotationHistoryPath();
}

/** Read the history from disk. Missing, unreadable or foreign is empty: this is
 *  a record of what happened, never a reason to fail a rotation. */
export function readRotationHistory(path = activeRotationHistoryPath()) {
	try {
		return parseRotationHistory(readFileSync(path, "utf8"));
	} catch {
		return emptyRotationHistory();
	}
}

/** Write the history atomically, best-effort: a read-only HOME logs one line
 *  and the rotation still stands. */
export function writeRotationHistory(history, path = activeRotationHistoryPath()) {
	try {
		mkdirSync(dirname(path), { recursive: true });
		const temp = `${path}.tmp`;
		writeFileSync(temp, JSON.stringify(history));
		renameSync(temp, path);
	} catch (err) {
		const reason = err && err.message ? err.message : String(err);
		process.stderr.write(`pi-free-bridge relay: could not write the rotation history (${reason})\n`);
	}
	return history;
}

function recordWarpRotation(record) {
	const path = activeRotationHistoryPath();
	const history = appendRotationRecord(readRotationHistory(path), record);
	writeRotationHistory(history, path);
	return history;
}

// ---------------------------------------------------------------------------
// The local park is keyed by the constant "local", not by the address that
// earned it: the relay never learns its own public IP on the request path. A
// new address after an ISP change would therefore keep the panel saying parked
// and keep warp first in the order until the clock ran out. The park records
// the address it belongs to (best-effort echo) and a re-check lifts it when the
// address moved.
// ---------------------------------------------------------------------------

const LOCAL_IP_ECHO_URL = process.env.RELAY_LOCAL_IP_ECHO_URL?.trim() || "https://api.ipify.org?format=json";
const LOCAL_IP_ECHO_TIMEOUT_MS = 4_000;
export const LOCAL_PARK_RECHECK_MS = 5 * 60_000;

/** Last public address this process observed for the local egress, and when.
 *  The watchdog refreshes it on its own cadence (auto mode's first egress is
 *  the local one); the panel publishes it so a moved address is visible. */
let localIpObserved;
let localIpLastEchoAt;

/** Whether this tick should ask the public-IP echo again. Reuses the same
 *  cadence as the local-park recheck so a short watchdog interval cannot hammer
 *  the echo service on every tick. A seeded observation from the ledger does
 *  not count as an echo attempt, so the first tick after a restart still runs. */
export function localIpSampleDue(now = Date.now()) {
	if (!Number.isFinite(localIpLastEchoAt)) return true;
	if (!Number.isFinite(now)) return true;
	if (now < localIpLastEchoAt) return true;
	return now - localIpLastEchoAt >= LOCAL_PARK_RECHECK_MS;
}

function normalizeLocalIp(ip) {
	const key = quotaEgressKey(ip);
	return key && key !== LOCAL_EGRESS_KEY ? key : undefined;
}

/** Pure: does the local park still belong to this machine? `false` is the only
 *  evidence that the address moved: a missing current address (echo unreachable)
 *  or a park recorded without one is unknown and keeps the park — lifting it on
 *  a guess spends a request on an address the gate may already have refused. */
export function localParkVerdict(entry, currentIp) {
	const stored = normalizeLocalIp(entry && entry.local_ip);
	const current = normalizeLocalIp(currentIp);
	if (!stored || !current) return undefined;
	return stored === current;
}

/** Best-effort public-address echo. Never throws: no answer is no evidence. */
async function echoLocalIp(timeoutMs = LOCAL_IP_ECHO_TIMEOUT_MS) {
	try {
		const res = await fetch(LOCAL_IP_ECHO_URL, { signal: AbortSignal.timeout(timeoutMs) });
		if (!res || !res.ok) return undefined;
		const body = await res.json();
		return typeof body?.ip === "string" ? body.ip.trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}

/** Stamp the parked local entry with the address that earned the 429. */
async function recordLocalParkIp(now = Date.now(), echo = echoLocalIp) {
	const currentIp = normalizeLocalIp(await echo());
	if (!currentIp) return;
	const entry = quotaLedger.egresses[LOCAL_EGRESS_KEY];
	if (!entry || normalizeLocalIp(entry.local_ip) === currentIp) return;
	quotaLedger = writeQuotaLedger(
		{
			version: QUOTA_LEDGER_VERSION,
			egresses: { ...quotaLedger.egresses, [LOCAL_EGRESS_KEY]: { ...entry, local_ip: currentIp } },
		},
		activeQuotaLedgerPath(),
		now,
	);
}

/** Lift the local park when the public address no longer matches the one the
 *  429 belonged to. Safe to call at any time: it only reaches the network while
 *  a park is live, and it never un-parks without evidence. */
export async function revalidateLocalPark({ now = Date.now(), echo = echoLocalIp } = {}) {
	const entry = quotaLedger.egresses[LOCAL_EGRESS_KEY];
	const entryUntil =
		entry && typeof entry.parked_until === "number" && Number.isFinite(entry.parked_until)
			? entry.parked_until
			: 0;
	if (!(Math.max(localParkedUntil, entryUntil) > now)) return { checked: false, unparked: false };

	const currentIp = normalizeLocalIp(await echo());
	const verdict = localParkVerdict(entry, currentIp);
	if (verdict === false) {
		const from = entry.local_ip;
		localParkedUntil = 0;
		const egresses = { ...quotaLedger.egresses };
		delete egresses[LOCAL_EGRESS_KEY];
		quotaLedger = writeQuotaLedger(
			{ version: QUOTA_LEDGER_VERSION, egresses },
			activeQuotaLedgerPath(),
			now,
		);
		process.stderr.write(
			`pi-free-bridge relay: local egress unparked — its public address moved (${from} -> ${currentIp})\n`,
		);
		logWarpEvent("local_unparked_ip_changed", { from, to: currentIp });
		return { checked: true, unparked: true };
	}
	// A park recorded before the address was known gets one now, so the next
	// check has something to compare instead of staying blind until it expires.
	if (entry && !normalizeLocalIp(entry.local_ip) && currentIp && entryUntil > now) {
		quotaLedger = writeQuotaLedger(
			{
				version: QUOTA_LEDGER_VERSION,
				egresses: { ...quotaLedger.egresses, [LOCAL_EGRESS_KEY]: { ...entry, local_ip: currentIp } },
			},
			activeQuotaLedgerPath(),
			now,
		);
	}
	return { checked: true, unparked: false };
}

/**
 * Sample the local public address and remember it for the panel, and lift a
 * live local park when the address no longer matches the one that earned the
 * 429. Same evidence rule as `revalidateLocalPark`: no echo answer, no change.
 * Called by the watchdog on every tick, so in `auto` mode (local first) an ISP
 * change stops being invisible until the park clock runs out.
 */
export async function verifyLocalIp({ now = Date.now(), echo = echoLocalIp } = {}) {
	localIpLastEchoAt = now;
	let rawIp;
	try {
		rawIp = await echo();
	} catch {
		return { checked: false, unparked: false };
	}
	const currentIp = normalizeLocalIp(rawIp);
	if (!currentIp) return { checked: false, unparked: false };
	const entry = quotaLedger.egresses[LOCAL_EGRESS_KEY];
	const entryUntil =
		entry && typeof entry.parked_until === "number" && Number.isFinite(entry.parked_until)
			? entry.parked_until
			: 0;
	const parkLive = Math.max(localParkedUntil, entryUntil) > now;
	if (parkLive && localParkVerdict(entry, currentIp) === false) {
		// A single mismatching sample can be a flapping or load-balanced echo
		// endpoint; confirm the moved address once before lifting a live park.
		let confirmRaw;
		try {
			confirmRaw = await echo();
		} catch {
			confirmRaw = undefined;
		}
		const confirmedIp = normalizeLocalIp(confirmRaw);
		if (confirmedIp !== currentIp) {
			logWarpEvent("local_ip_unconfirmed", { first: currentIp, second: confirmedIp ?? null });
			return { checked: false, unparked: false };
		}
	}
	localIpObserved = { ip: currentIp, at: now };
	// The address was sampled above; revalidateLocalPark receives a thunk
	// returning that sample so a confirmed check never asks the echo again.
	const revalidation = await revalidateLocalPark({ now, echo: async () => currentIp });
	return { checked: true, ip: currentIp, unparked: revalidation.unparked === true };
}

/** Test-only: what the process last saw as the local public address. */
export function localIpStateForTests() {
	return localIpObserved ? { ...localIpObserved } : undefined;
}

// ---------------------------------------------------------------------------
// Proxy capability detection (S11)
// ---------------------------------------------------------------------------
//
// The relay hides its per-request choice in the proxy credential, which only
// means something to a proxy that reads it. An older binary has no
// `GET /exits` — and therefore no exit to prefer — so the relay must not claim it
// routes, and `/health` reports the truth instead of a preference that nothing
// honours.
//
// The capability is DECLARED, never probed. Probing `/exits` on a binary without
// that route lands in the proxy's catch-all, and the catch-all defect (D7) charges
// the request to an exit: 30 minutes out of rotation for one diagnostic read. The
// owner's live binary has that defect today, so a probe is not a harmless question.
// `/health` is a real route on every build, so that is where the question is asked.

/** The probe's own bound. It rides on `/health`, which a human waits for, so it
 *  may never outlive a second's patience. */
const WARP_EXITS_TIMEOUT_MS = 2_000;
/** One minute: a proxy is restarted by a human, not by the second, and a probe
 *  per `/health` would be a request to the proxy for every diagnostic read. */
const WARP_EXITS_TTL_MS = 60_000;

let warpExitsProbe;

/** Pure: does this `/health` body declare the structured exits route? The proxy
 *  states it additively as `"capabilities": {"exits": true}`, and the shape is
 *  nested so it can grow (`capabilities.swap`, `capabilities.prefer`) without flat
 *  name collisions. An older binary does not carry the key at all — absence, never
 *  `false`, because absence cannot be faked by a build that lacks the route. */
export function warpDeclaredExits(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return false;
	const capabilities = body.capabilities;
	return Boolean(capabilities && typeof capabilities === "object" && capabilities.exits === true);
}

/** Pure: the hot-exit verbs a `/health` body declares. The proxy publishes them
 *  as `capabilities.exit_control` with `add` and `remove` exact booleans; the
 *  key or either flag absent means a legacy build for those verbs, and the
 *  relay never probes a route the proxy did not declare. Returns `undefined`
 *  when no exit_control object is present. */
export function warpExitControl(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
	const capabilities = body.capabilities;
	if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return undefined;
	const control = capabilities.exit_control;
	if (!control || typeof control !== "object" || Array.isArray(control)) return undefined;
	return { add: control.add === true, remove: control.remove === true };
}

/** Pure: does this snapshot allow retiring and replacing a parked exit? Both
 *  verbs must be declared: half a contract cannot take an exit out and put a
 *  fresh one in. */
function hotExitCapable(snapshot) {
	return Boolean(snapshot && snapshot.exitControl && snapshot.exitControl.add && snapshot.exitControl.remove);
}

/** Record what a `/health` read said about the capability. The request path
 *  already reads that endpoint right before choosing an exit, so the declaration
 *  costs nothing there — no probe, no extra hop, and an old binary sees exactly
 *  the traffic it sees today. */
/** Pure: the proxy's build identity from a `/health` body (S29). Three states,
 *  never two: an identifiable commit; a proxy that answered without one (the Go
 *  default is the literal `unknown`, which is absence of identity, not a
 *  commit); and `undefined` when the body carried no `build` object at all,
 *  which the caller publishes as `null`. Collapsing "no identity" into "no
 *  answer" would make the relay claim it never heard from a proxy that did
 *  answer. */
export function warpBuildFact(body) {
	const build = body && typeof body === "object" ? body.build : undefined;
	if (!build || typeof build !== "object" || Array.isArray(build)) return undefined;
	const commit = typeof build.commit === "string" ? build.commit.trim() : "";
	const builtAt = typeof build.built_at === "string" ? build.built_at.trim() : "";
	return {
		commit: commit && commit !== "unknown" ? commit : null,
		builtAt: builtAt || null,
	};
}

function recordWarpCapability(proxy, body, now) {
	warpExitsProbe = {
		proxy,
		at: now,
		value: warpDeclaredExits(body) ? "structured" : "legacy",
		build: warpBuildFact(body),
		exitControl: warpExitControl(body),
	};
}

/** The hot-exit declaration from the last `/health` read for this proxy. No
 *  extra request: the capability question already read that body, and an absent
 *  object stays `undefined` (legacy). */
function cachedExitControl(config) {
	const proxy = String(config?.warpProxy ?? "").trim().replace(/\/+$/, "");
	if (!proxy || !warpExitsProbe || warpExitsProbe.proxy !== proxy) return undefined;
	return warpExitsProbe.exitControl;
}

/** The proxy's own declaration, from the last `/health` read. No credential is
 *  sent: this is the question that decides whether a credential would mean
 *  anything. `legacy` is a proxy that answered without declaring the route,
 *  `unknown` is no evidence either way — nothing read yet, or a proxy that did
 *  not answer at all. On a cold cache it reads `/health`, which is a real route
 *  on every build; it never asks for `/exits`, because a binary without that
 *  route sends the probe into its catch-all and the catch-all defect charges the
 *  request to an exit (D7, D9). */
export async function warpExitsCapability(config, now = Date.now()) {
	const proxy = String(config?.warpProxy ?? "").trim().replace(/\/+$/, "");
	if (!proxy) return "unknown";
	const cached = warpExitsProbe;
	if (cached && cached.proxy === proxy && now - cached.at < WARP_EXITS_TTL_MS) return cached.value;

	const snapshot = await readWarpSnapshot(config, now);
	if (snapshot === undefined) {
		// No answer is not a verdict: cache the absence so a dead proxy is asked
		// once per window instead of once per diagnostic read.
		warpExitsProbe = { proxy, at: now, value: "unknown" };
		return "unknown";
	}
	return warpExitsProbe?.proxy === proxy ? warpExitsProbe.value : "unknown";
}

/** The proxy's build identity, from the same cached `/health` read the capability
 *  question already performs (S29). No extra request: the probe carries the build
 *  when it recorded one. `null` means no answer yet or a body without `build`;
 *  `{commit: null}` means the proxy answered but cannot say what it is. */
export async function warpBuildIdentity(config, now = Date.now()) {
	const proxy = String(config?.warpProxy ?? "").trim().replace(/\/+$/, "");
	if (!proxy) return null;
	await warpExitsCapability(config, now);
	if (!warpExitsProbe || warpExitsProbe.proxy !== proxy) return null;
	return warpExitsProbe.build ?? null;
}

// ---------------------------------------------------------------------------
// Preferred routing: one exit per attempt, from the proxied facts (S2, S3, S9)
// ---------------------------------------------------------------------------
//
// `warp-minimal` publishes the pool as facts (`GET /exits`) and takes the
// preference as a verb (the proxy credential, L5). The relay is the only side
// that knows which egress IP the gate refused, so the choice is made here and
// the proxy is asked for nothing but the list.
//
// Two properties shape the code below. A request may never pay an extra HTTP hop
// for a decision the previous request just made, hence the 5s cache. And a
// preference that nothing honours is worse than none (S11), hence the guard on
// the capability probe: an older binary is never sent a credential.
//
// `state` is ELIGIBILITY, not liveness: the proxy derives it from `stateLocked()`
// (enrolled, tunnel not nil, no cooldown, not draining, no open stream), and no
// health check runs on that path — a silently dead tunnel still reports
// `healthy`. The only liveness signal the relay holds is `observed_at`: a dead
// tunnel stops renewing its trace, and the address it publishes ages. So state
// decides whether an exit may be used at all, and freshness decides which one is
// used first.

/** The states that make an exit eligible at all. Everything else — `draining`,
 *  `cooldown`, `starting` — is the proxy saying it cannot serve now. */
const ELIGIBLE_WARP_EXIT_STATES = new Set(["healthy", "in_use"]);

/** The detail read is shared by every request inside this window. */
const WARP_EXITS_DETAIL_TTL_MS = 5_000;

/** Pure: how stale an `observed_at` may be before the relay stops vouching for
 *  the address (S9). The proxy caches the trace 45s per exit, so anything older
 *  than that may be a recycled value; past two minutes the relay simply cannot
 *  answer for the address, which is the liveness gate — not a freshness hint.
 *  Such an exit still EXISTS, it is only not preferable. */
export const WARP_EXIT_STALE_MS = 120_000;

// `{ proxy, at, entries }` of the last read, `entries` being `undefined` when
// the read failed. A failure is cached too: a proxy that just refused is asked
// once per window, not once per request.
let warpExitsDetailCache;
// The exit the last attempt actually NAMED in the proxy credential, or
// `undefined` when nothing was preferred. `/health` publishes it (S12).
let preferredExitId;

/** Pure: `observed_at` is absolute epoch SECONDS while `Date.now()` is
 *  milliseconds, so this is the only place the two are ever put on one scale.
 *  `0` means "never observed", which is not 1970 and not stale: it is absent. */
export function warpExitObservedAtMs(value) {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	return value * 1000;
}

/** Pure: how many listed exits carry an egress address the ledger can key. A
 *  stale address still counts: the exit exists, it is only not preferable. */
export function countWarpExitAddresses(entries) {
	let count = 0;
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (entry && quotaEgressKey(entry.ip)) count += 1;
	}
	return count;
}

/** Pure: may this exit serve the next request (S9)? `state` is eligibility
 *  only; the liveness signal is `observed_at`, and it is the proxy's own promise
 *  that the address was reachable recently enough to vouch for. `ip` is the
 *  egress address, never the device endpoint, and the two live exits sit in
 *  different /64s — nothing here assumes otherwise. */
export function isWarpExitChoosable(entry, now = Date.now()) {
	if (!entry || typeof entry !== "object") return false;
	if (!ELIGIBLE_WARP_EXIT_STATES.has(entry.state)) return false;
	if (!quotaEgressKey(entry.ip)) return false;
	const observed = warpExitObservedAtMs(entry.observed_at);
	if (observed === undefined) return false;
	return now - observed <= WARP_EXIT_STALE_MS;
}

/** The exit the `parallel` rotation named last (S3). Module state on purpose: the
 *  sequence is a property of the relay's traffic, not of one request, and it only
 *  ever moves at the boundary that names an exit — never inside the pure helpers,
 *  and never from `/health`, which reports and must not consume a turn. It is an
 *  IDENTITY, not an index: a park that shrinks the clean set between two requests
 *  must not re-index the modulus onto the exit the previous request just used,
 *  which is what a numeric turn did (two consecutive requests on one address).
 *  Reset by `resetWarpStateForTests`. */
let warpExitLastId;

/** Pure: the eligible exits in the order a mode prefers them. `default` is the
 *  rule that already shipped — freshest address first, because `healthy` does
 *  not promise a live tunnel and the stamp is the only evidence of life the
 *  relay has (S9 of relay-warp). `fifo` and `parallel` take the POOL's own
 *  order, so their sequence is fixed by the proxy and not by a stamp that moves
 *  under the operator (S2, S3). */
function modeOrderedWarpExits(eligible, mode) {
	if (mode === "fifo" || mode === "parallel") return eligible.slice();
	return eligible.slice().sort((a, b) => b.observed_at - a.observed_at);
}

/** The exit this mode prefers, or `undefined` when no exit is clean. A park is
 *  the strongest evidence the relay has — the gate itself refused that address —
 *  so it is applied to every mode: a parked exit is not a candidate, not even a
 *  turn, and the set the rotation walks is the clean one (S4). Nothing clean is
 *  still `undefined`, so the caller's all-parked rule stays exactly what it was:
 *  the terminal attempt through the LAST candidate is what names an exit there,
 *  instead of an empty set (S4). */
function cleanWarpExit(
	eligible,
	ledger,
	now,
	mode = DEFAULT_WARP_EXIT_MODE,
	turn,
	model,
) {
	const ordered = modeOrderedWarpExits(eligible, mode);
	if (mode !== "parallel") {
		const id = chooseWarpExit(ordered, ledger, now, model);
		return id === undefined ? undefined : ordered.find((entry) => entry.id === id);
	}
	// `parallel` walks the clean set one turn at a time: with two exits the turns
	// alternate, and while only one is left it serves every turn, so the rotation
	// can never empty the set (S3, S4).
	const clean = cleanWarpExits(ordered, ledger, now, model);
	if (clean.length === 0) return undefined;
	// The next turn is the clean exit AFTER the one just named, in this mode's own
	// order, wrapping. Keyed by identity so a park that shrinks the set continues
	// the walk instead of restarting it on the exit the last request used (S3).
	const lastIndex = turn ? ordered.findIndex((entry) => entry.id === turn) : -1;
	if (lastIndex === -1) return clean[0];
	for (let step = 1; step <= ordered.length; step += 1) {
		const candidate = ordered[(lastIndex + step) % ordered.length];
		if (clean.some((entry) => entry.id === candidate.id)) return candidate;
	}
	return clean[0];
}

/** Pure: the exit this attempt should prefer, or `undefined` for "prefer
 *  nothing". The filter is this module's policy: eligible state, keyable address
 *  and a live enough observation. The parked-address rule is `chooseWarpExit`,
 *  the one place parks are honoured (S9). `mode` and `turn` (the exit id named
 *  last) are the exit-selection switch (S1-S3). */
export function preferredWarpExit(entries, ledger, now = Date.now(), mode, turn, model) {
	const eligible = (Array.isArray(entries) ? entries : []).filter((entry) =>
		isWarpExitChoosable(entry, now),
	);
	return cleanWarpExit(
		eligible,
		ledger,
		now,
		normalizeWarpExitMode(mode) ?? DEFAULT_WARP_EXIT_MODE,
		turn,
		model,
	);
}

/** Pure: the exits array of a `/exits` body. Anything that is not an array is
 *  not the contract, and an entry without an id is not an exit; every other
 *  field stays optional, because the proxy omits `ip`/`family`/`observed_at` for
 *  an exit whose trace never resolved (L12) and serves the last known `ip` with
 *  an old `observed_at` once it stops resolving. */
export function parseWarpExits(body) {
	if (!Array.isArray(body)) return undefined;
	const entries = [];
	for (const entry of body) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const id = typeof entry.id === "string" ? entry.id.trim() : "";
		if (!id) continue;
		entries.push({
			id,
			state: typeof entry.state === "string" ? entry.state.trim().toLowerCase() : undefined,
			ip: typeof entry.ip === "string" && entry.ip.trim() ? entry.ip.trim() : undefined,
			observed_at: typeof entry.observed_at === "number" ? entry.observed_at : undefined,
		});
	}
	return entries;
}

/** GET `<proxy>/exits`, parsed, cached for five seconds. A non-200, an
 *  unparseable body and a non-array all read as `undefined`: no evidence about
 *  the pool, which is the same answer a request gives when nothing is clean.
 *  `fresh` skips the cache and replaces it: a round that just enrolled exits must
 *  read the pool it produced, not the one that was there before it (S4). */
export async function readWarpExitsDetail(config, now = Date.now(), { fresh = false } = {}) {
	const proxy = String(config?.warpProxy ?? "").trim().replace(/\/+$/, "");
	if (!proxy) return undefined;
	const cached = warpExitsDetailCache;
	if (!fresh && cached && cached.proxy === proxy && now - cached.at < WARP_EXITS_DETAIL_TTL_MS)
		return capWarpExits(cached.entries, config?.warpMaxExits);

	let entries;
	try {
		const res = await fetch(`${proxy}/exits`, {
			method: "GET",
			signal: AbortSignal.timeout(WARP_EXITS_TIMEOUT_MS),
		});
		if (res.status === 200) {
			try {
				entries = parseWarpExits(await res.json());
			} catch {
				entries = undefined;
			}
		}
	} catch {
		entries = undefined;
	}
	warpExitsDetailCache = { proxy, at: now, entries };
	return capWarpExits(entries, config?.warpMaxExits);
}

/** The exit this attempt prefers, or `undefined` to keep today's request. An
 *  older proxy is never even asked for the list: a credential it cannot read is
 *  a preference nothing honours (S11). */
async function preferredExitForAttempt(config, now, model) {
	if ((await warpExitsCapability(config, now)) !== "structured") return undefined;
	const entries = await readWarpExitsDetail(config, now);
	// S1-S3: the configured mode decides WHICH clean exit is named. The turn is
	// read here, at the one boundary that names an exit, and advanced once per
	// attempt that asked — never by the pure helpers, and never by `/health`.
	const mode = normalizeWarpExitMode(config.warpExitMode) ?? DEFAULT_WARP_EXIT_MODE;
	const clean = preferredWarpExit(entries, quotaLedger, now, mode, warpExitLastId, model);
	if (mode === "parallel") warpExitLastId = clean ? clean.id : warpExitLastId;
	if (clean) return clean;
	// S28: a pool whose every egress is parked is not a reason to leave the choice
	// to the proxy — one final attempt goes through the last candidate in the
	// ladder's own order, so a refusal is never synthesized from the ledger alone.
	//
	// But naming buys ATTRIBUTION, and attribution buys nothing for an address the
	// ledger already holds: every candidate is parked, so the park is already
	// recorded. Naming one there spends a parked request before round 1 runs and
	// pushes the terminal attempt off the last candidate (S27, S28), which is why
	// the fully parked pool is the one case that names nothing: the free round's
	// `clean.length === 0` branch takes that last candidate in the right order. A
	// pool that is unclean for any OTHER reason keeps today's fallback untouched.
	const ordered = orderedWarpExits(entries, now);
	if (
		ordered.length > 0 &&
		ordered.every((exit) => isEgressParked(quotaLedger, exit.ip, now, model))
	)
		return undefined;
	return terminalWarpExit(ordered);
}

/** S4/S7: remember the address a 429 is attributable to. The attribution is the
 *  attempt itself: it carried this exit's credential, so the address that served
 *  it is known without guessing. Two things must both hold — a `retry-after`
 *  that parses (S6) and a cause the relay can justify (S7). An unknown session id
 *  fails exactly like a spent quota, so a `session_suspect` 429 burns nothing. */
function parkWarpExitOn429(config, exit, response, model, now = Date.now()) {
	if (!exit) return;
	const parkedMs = parkDurationMs(response.headers.get("retry-after"));
	if (!parkedMs) return;
	// The same inputs `/health` passes: one verdict, one meaning.
	const verdict = classifyGate429({
		sessionSource: config.sessionSource,
		warp429Streak,
		parkedSeconds: Math.max(0, Math.ceil((localParkedUntil - now) / 1000)),
	});
	if (verdict.cause === "session_suspect") {
		logWarpEvent("warp_park_skipped", { reason: verdict.cause, exit: exit.id, model });
		return;
	}
	rememberQuotaPark({
		ip: exit.ip,
		exitId: exit.id,
		parkedUntil: now + parkedMs,
		reason: "gate_429",
		now,
		model,
	});
	// The announcement stays byte-identical to the global park: the model scope is
	// an additive fact, and it already travels in the structured event below.
	process.stderr.write(
		`pi-free-bridge relay: warp exit ${exit.id} parked for ${Math.round(parkedMs / 1000)}s after its own 429\n`,
	);
	logWarpEvent("warp_parked", {
		exit: exit.id,
		parkedMs,
		ip: quotaEgressKey(exit.ip),
		cause: verdict.cause,
		model: typeof model === "string" && model.trim() ? model.trim() : undefined,
	});
}

// ---------------------------------------------------------------------------
// Warp event log (S1, S2)
// ---------------------------------------------------------------------------
//
// Every warp decision that costs something — a 429 observed, a rotation asked
// for, the drain that refused to let it run, the exit that came back — is
// written as one JSON object per line. This exists because the relay writes its
// diagnostics to stderr, and stderr goes to a pipe the parent drains: when a
// turn dies the evidence dies with it. A file survives.
//
// What is never written: request bodies, headers, prompts, or the gate's error
// body. Those are the user's content. An event records the decision, not the
// traffic.

/** The size at which the log rolls. One file plus one `.1` is already weeks of
 *  incidents; an unbounded file is unreadable exactly when it is needed. */
export const LOG_LIMIT_BYTES = 5 * 1024 * 1024;

/** Pure: one log record. `JSON.stringify` escapes newlines, so a reason that
 *  carries one can never forge a second event. */
export function logLine(ev, fields = {}, now = Date.now()) {
	return `${JSON.stringify({ t: new Date(now).toISOString(), ev, ...fields })}\n`;
}

/** Pure: whether the live file has to roll before the next record. An
 *  unreadable size (`NaN`) never rolls — a log that cannot measure itself is not
 *  a reason to throw away the incident being written. */
export function shouldRotateLog(size, limit = LOG_LIMIT_BYTES) {
	return Number.isFinite(size) && size >= limit;
}

/** Build the writer. No path means no file and no work at all: the log is
 *  opt-in (`RELAY_LOG_FILE`), and an unset value must cost nothing on the
 *  request path. Every failure is swallowed on purpose — a full disk is not a
 *  reason to fail a user's turn. */
export function makeEventLogger(file, { limit = LOG_LIMIT_BYTES, now = Date.now } = {}) {
	const path = String(file ?? "").trim();
	if (!path) return () => {};
	let size;
	const measure = () => {
		if (size !== undefined) return;
		try {
			size = statSync(path).size;
		} catch {
			size = 0;
		}
	};
	return (ev, fields) => {
		try {
			measure();
			if (shouldRotateLog(size, limit)) {
				// Windows refuses `rename` onto an existing name, so the kept
				// generation is removed first: the contract is one `.1`, always.
				try {
					rmSync(`${path}.1`, { force: true });
				} catch {
					/* best effort: a missing previous generation is the normal case */
				}
				renameSync(path, `${path}.1`);
				size = 0;
			}
			const line = logLine(ev, fields, now());
			appendFileSync(path, line);
			size += Buffer.byteLength(line);
		} catch {
			/* a log that cannot write must never fail a request */
		}
	};
}

let logWarpEvent = makeEventLogger(process.env.RELAY_LOG_FILE);

// ---------------------------------------------------------------------------
// Manual rotation (S3)
// ---------------------------------------------------------------------------
//
// The relay binds 127.0.0.1 only (`server.listen(port, "127.0.0.1")`), so a
// control route is loopback by construction and needs no token: the only peer
// that can reach it is a process on this machine.

/** Pure: the one control request the relay answers. Anything that is not an
 *  exact match keeps flowing to the proxy path — a control route that matched by
 *  prefix would eat a user request. */
export function warpControlRoute(method, pathname) {
	if (method === "POST" && pathname === "/warp/recycle") return "recycle";
	return undefined;
}

/** Best-effort: why a manual rotation was refused. The authoritative trace of
 *  the decision is the event log (`rotate_skipped` with its reason); this only
 *  spares the caller from reading the log for the common cases. The drain is not
 *  one of them: it never refuses on its own — a valve that expires lets the
 *  rotation run, because a hung stream must not trap the request that ate the
 *  429. */
function refusalReason(config, inFlightBefore, rotated, snapshot) {
	if (rotated) return undefined;
	if (inFlightBefore || warpRecycleInFlight) return "in_flight";
	if (!config.warpProxy) return "no_proxy";
	// The proxy's own `/health` never answered, so there is nothing to confirm
	// against: saying the POST went unconfirmed would hide a dead proxy.
	if (!snapshot) return "proxy_down";
	return "not_confirmed";
}

/** Pure: the order the manual sweep drains exits in (S11). The exit the proxy
 *  publishes as `in_use` goes first — it is the one serving the burst that
 *  prompted the command — and the rest follow in snapshot order. An exit the
 *  proxy already parked (`cooldown`), is draining/removing, or is still
 *  starting is never a target: asking to swap one spends a POST to be told no. */
function sweepTargets(snapshot) {
	if (!snapshot || !Array.isArray(snapshot.exits)) return [];
	const notATarget = new Set(["cooldown", "draining", "removing", "starting"]);
	const candidates = snapshot.exits.filter((exit) => exit.id && !notATarget.has(exit.state));
	const inUse = candidates.filter((exit) => exit.state === "in_use");
	return [...inUse, ...candidates.filter((exit) => exit.state !== "in_use")];
}

/** S11: the manual recovery, by the CHEAPEST step first, reported per step.
 *
 *  One usable exit means there is no standby, so the only step that can work is
 *  the recycle. Otherwise the sweep drains exits one at a time, `in_use` first,
 *  and stops as soon as one usable exit remains: draining every exit at once is
 *  what emptied the pool (`acquire failed: no WARP exit available (all cooling
 *  down or starting)`). Two consequences of that rule:
 *
 *  - A two-exit pool spends exactly ONE swap per invocation and a three-exit
 *    pool at most two. The bound is the pool the sweep STARTED from, never the
 *    live count: the drain is asynchronous and the proxy may keep reporting the
 *    drained exit for up to 120s (S14), so following the live number would sweep
 *    the whole pool in one run.
 *  - Nothing waits for a drain to settle. The id of the exit that was drained is
 *    usable state for the report; the settle verdict belongs to a later
 *    automatic run (`judgeStrandedWarpSwap`), never to this command.
 *
 *  S13: a pool holding a parked exit goes to the recycle in either branch — the
 *  swap replaces one exit and leaves the 30 minute parks in place, while fresh
 *  enrollments are the only thing that clears them.
 *
 *  A refused swap (409 no standby, or a proxy without the route) STOPS the
 *  sweep: insisting spends enrollments on a pool that just said no, and falling
 *  back to the recycle in the same run is only allowed when the pool itself was
 *  the reason (the single-exit branch above). */
export async function manualWarpRecycle(config) {
	const inFlightBefore = warpRecycleInFlight;
	// One pool read decides the cheapest step, and the same read is the
	// pre-POST snapshot the rotation confirms against. With no proxy there is no
	// pool to read, and the rotation below reports `no_proxy` on its own.
	const snapshot = config.warpProxy ? await readWarpSnapshot(config) : undefined;
	const parked = hasParkedExit(snapshot);
	const startUsable = usableExitCount(snapshot);
	const steps = [];
	let current = snapshot;
	let reason;

	if (parked || !(startUsable >= 2)) {
		if (parked) logWarpEvent("manual_sweep_skip_swap", { reason: "cooldown" });
		const rotation = await runWarpRotation(config, undefined, snapshot);
		reason = refusalReason(config, inFlightBefore, rotation.rotated, snapshot);
		const action = rotation.via === "hot_exit" ? "hot_exit" : "recycle";
		steps.push({
			action,
			...(rotation.via ? { via: rotation.via } : {}),
			outcome: rotation.rotated ? "accepted" : reason === "not_confirmed" ? "refused" : "degraded",
			// No rotation, no new observation: the last count read is the honest one.
			usable: rotation.usable ?? usableExitCount(current) ?? null,
		});
	} else {
		const targets = sweepTargets(snapshot);
		const budget = Math.max(0, startUsable - 1);
		for (let index = 0; index < budget; index += 1) {
			const target = targets[index];
			if (!target) break;
			// Never start a swap that would leave zero usable exits.
			if (!(usableExitCount(current) >= 2)) break;
			const swap = await swapWarpExit(config, target.id);
			if (swap.swapped) {
				// The step is judged by the pool it left behind, so the pool is re-read
				// after every ACCEPTED swap and the sweep stops at one usable exit.
				const next = await readWarpSnapshot(config);
				if (next) current = next;
			}
			steps.push({
				action: "swap",
				exit: target.id,
				outcome: swap.swapped ? "accepted" : swap.reason === "unavailable" ? "degraded" : "refused",
				usable: usableExitCount(current) ?? null,
			});
			if (!swap.swapped) {
				reason = swap.reason;
				break;
			}
		}
	}

	const rotated = steps.some(
		(step) => (step.action === "recycle" || step.action === "hot_exit") && step.outcome === "accepted",
	);
	const result = {
		ok: steps.length > 0 && steps.every((step) => step.outcome === "accepted"),
		rotated,
		steps,
		usable: usableExitCount(current) ?? null,
		warpMode: config.warpMode,
		warpRecycles,
		warp429Streak,
		delivering: deliveringWarpStreams,
	};
	if (reason) result.reason = reason;
	logWarpEvent("manual_sweep", {
		steps: steps.map((step) => ({
			action: step.action,
			...(step.exit ? { exit: step.exit } : {}),
			outcome: step.outcome,
			usable: step.usable,
		})),
		usable: result.usable,
		...(reason ? { reason } : {}),
	});
	return result;
}

// ---------------------------------------------------------------------------
// Test-only hooks (test/relay.test.mjs)
// ---------------------------------------------------------------------------
// The relay reaches the network through the global `fetch` and keeps the warp
// counters in module state, so the request path is testable under plain Node by
// swapping one and reading the other. Nothing in the relay calls what follows:
// it exists only so a test can start from a known state, shrink the 10s window
// and see the numbers `/health` would publish.

/** Test-only: reset the module-level warp state between cases. */
export function resetWarpStateForTests() {
	warp429Streak = 0;
	warpRecycles = 0;
	warpRecycleInFlight = false;
	warpResends = 0;
	warpSwapInFlight = false;
	warpSwaps = 0;
	warpCrossExitAttempts = 0;
	warpTerminal429s = 0;
	warpSwapUnsupported = false;
	warpSwapUnsupportedWarned = false;
	warpSwapStrandedStreak = 0;
	warpSwapPoolBefore = undefined;
	warpSwapEnabledOverride = true;
	tunnelExit = undefined;
	warpPreferred = false;
	lastEgress = undefined;
	localParkedUntil = 0;
	deliveringWarpStreams = 0;
	quotaLedger = emptyQuotaLedger();
	quotaLedgerFile = undefined;
	rotationHistoryIsolated = true;
	rotationHistoryFile = undefined;
	warpExitsProbe = undefined;
	warpExitsDetailCache = undefined;
	warpExitLastId = undefined;
	preferredExitId = undefined;
	lastFailure = undefined;
	ladderBudgetForTests = undefined;
	enrollmentStamps = [];
	lastLadder = undefined;
	tokenSaverStats = { blocksCompacted: 0, bytesBefore: 0, bytesAfter: 0, bytesSaved: 0 };
	lastRequestTrace = undefined;
	localIpObserved = undefined;
	localIpLastEchoAt = undefined;
	resetWatchdogStateForTests();
}

/** Test-only: the state `/health` reports, without standing a server up. */
export function warpStateForTests() {
	return {
		warp429Streak,
		warpRecycles,
		warpResends,
		warpSwaps,
		warpCrossExitAttempts,
		warpTerminal429s,
		warpSwapInFlight,
		warpSwapUnsupported,
		tunnelExit,
		warpRecycleInFlight,
		warpPreferred,
		lastEgress,
		localParkedUntil,
		deliveringWarpStreams,
		preferredExitId,
		lastFailure,
		imageMimeChecksExpired,
		tokenSaver: { ...tokenSaverStats },
		lastRequestTrace,
	};
}

/** Test-only: turn the targeted swap off the way `RELAY_WARP_SWAP=0` does. The
 *  production flag is read once at load, which a test cannot re-read. */
export function setWarpSwapEnabledForTests(enabled) {
	warpSwapEnabledOverride = enabled !== false;
}

/** Test-only: shrink the rotation window; a real rotation poll would cost the
 *  suite 10s per case. Called with no arguments it restores the production
 *  defaults (10_000ms timeout, 250ms poll, 120_000ms drain valve), which are the
 *  contract. */
export function setWarpRotationTimingForTests(timeoutMs, pollMs, valveMs) {
	rotationTimeoutMs = Number.isFinite(timeoutMs) ? timeoutMs : ROTATION_TIMEOUT_MS;
	rotationPollMs = Number.isFinite(pollMs) ? pollMs : ROTATION_POLL_MS;
	drainValveMs = Number.isFinite(valveMs) ? valveMs : DRAIN_VALVE_MS;
}

/** Test-only: replace the budget the request's ladder clock is built from; the
 *  production knobs are read from the environment at load, which a test cannot
 *  re-read. Called with no arguments it restores them. */
export function setLadderBudgetForTests(budgetMs, reserveMs, estimateMs) {
	ladderBudgetForTests = Number.isFinite(budgetMs)
		? {
				budgetMs,
				...(Number.isFinite(reserveMs) ? { reserveMs } : {}),
				...(Number.isFinite(estimateMs) ? { estimateMs } : {}),
			}
		: undefined;
}

/** Test-only: pretend `count` responses are being delivered over warp now. */
export function setDeliveringStreamsForTests(count) {
	deliveringWarpStreams = Number.isFinite(count) ? count : 0;
}

/** Test-only: point the event log somewhere writable, or silence it with an
 *  empty string. The production writer is built once from `RELAY_LOG_FILE` at
 *  load, which a test cannot re-read. */
export function setLogFileForTests(file) {
	logWarpEvent = makeEventLogger(file);
}

/** POST /recycle and read the answer, because the status alone cannot tell an
 *  accepted rotation from a refused one. A `202` with `ok:false` means the proxy
 *  refused: a swap or another recycle already owns its state, and nothing
 *  happened. Nothing happened means nothing may be spent — no counter — and no
 *  waiting for a confirmation that cannot come.
 *
 *  The body also says which one refused it, without any new surface: only a swap
 *  publishes an exit in `draining`, so an exit in that state is the swap and its
 *  absence is the recycle. */
async function postRecycle(config) {
	const res = await fetch(`${config.warpProxy}/recycle`, {
		method: "POST",
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	let body;
	try {
		body = await res.json();
	} catch {
		body = undefined;
	}
	if (body && body.ok === false) {
		// `removing` outranks `draining` in the proxy's state precedence, so both
		// name a swap in progress and the recycle is blocked by it.
		const reason = warpExitSnapshot(body).exits.some(
			(exit) => exit.state === "draining" || exit.state === "removing",
		)
			? "blocked_by_swap"
			: "blocked_by_recycle";
		logWarpEvent("recycle_refused", { reason });
		return { accepted: false, reason };
	}
	return { accepted: true };
}

/** Pure (S3, S9): does the ledger spare this rotation? Only when it both explains
 *  the 429 and leaves somewhere to go — at least one exit parked, at least one
 *  clean. "Every exit clean" is deliberately NOT that fact: it is the shape of a
 *  ledger that recorded nothing (a 429 with no parseable `retry-after`, or a
 *  `session_suspect` verdict), and the rotation is the only recovery such a 429
 *  has. "No exit clean" is not it either: a fresh address is the way out. */
export function shouldSkipWarpRecycle(ordered, clean) {
	return clean.length > 0 && clean.length < ordered.length;
}

async function maybeRecycleWarp(config, model) {
	// One recycle at a time: a burst of concurrent 429s must not stack POSTs.
	if (warpRecycleInFlight) return;
	if (!needsWarpRecycle(warp429Streak)) return;
	if (!config.warpProxy) return;
	// S3/S9: rotating burns an enrollment and yields an address from the same
	// range. While a clean exit exists BECAUSE another one is parked, keep it:
	// the ledger already explains the 429 and the clean exit is the answer.
	//
	// But "every exit is clean" is not the same fact — it is what the ledger looks
	// like when nothing was recorded at all, and `parkWarpExitOn429` records
	// nothing for a 429 without a parseable `retry-after` or for a
	// `session_suspect` verdict. Reading that as "a clean exit exists" would
	// suppress the only recovery such a 429 has, which at baseline was the
	// rotation itself. So the skip needs a parked exit to justify it; with the
	// whole pool clean the rotation runs exactly as it did before.
	if ((await warpExitsCapability(config, Date.now())) === "structured") {
		const entries = await readWarpExitsDetail(config, Date.now());
		const ordered = orderedWarpExits(entries, Date.now());
		const clean = cleanWarpExits(ordered, quotaLedger, Date.now(), model);
		if (shouldSkipWarpRecycle(ordered, clean)) {
			logWarpEvent("recycle_skipped", { reason: "clean_exit_available", model });
			warp429Streak = 0;
			return;
		}
	}
	// This is the everyday `auto` rotation: a warp 429 the chain already absorbed
	// (warp 429, then a local success) lands here, not in the resend path. The
	// wait belongs to the POST, not to one of its callers, so it happens here too
	// — and still before the POST, never after.
	// No `client` is passed on purpose: this rotation repairs the exit for every
	// later request, not to serve a resend, so a caller that left is not a reason
	// to leave the burnt IP in place.
	if (!(await drainBeforeRotation())) return;
	// The wait is an await: a peer may have rotated meanwhile.
	if (warpRecycleInFlight) return;
	if (!needsWarpRecycle(warp429Streak)) return;
	warp429Streak = 0;
	warpRecycleInFlight = true;
	try {
		const control = cachedExitControl(config);
		if (control && control.add && control.remove) {
			const snapshot = await readWarpSnapshot(config);
			const hot = await hotRetireParkedExits(config, snapshot);
			if (hot.handled && !hot.fallback) {
				if (hot.skipped) return;
				if (hot.ok) {
					const replaced = await waitForPoolReplacement(config, snapshot, [], undefined, {
						requireUsableNew: true,
					});
					if (replaced.changed) {
						logWarpEvent("rotate_ok", { recycles: warpRecycles, via: "hot_exit" });
						process.stderr.write(
							`pi-free-bridge relay: warp parked exit retired hot (${hot.retired.join(", ")}) and replaced by ${replaced.newExit}\n`,
						);
					} else {
						logWarpEvent("rotate_failed", {
							reason: replaced.reason ?? "replacement_unconfirmed",
							via: "hot_exit",
						});
						process.stderr.write(
							`pi-free-bridge relay: warp parked exit retired hot (${hot.retired.join(", ")}) but no usable replacement was confirmed — ${replaced.reason ?? "unknown"}\n`,
						);
					}
				} else {
					process.stderr.write(
						`pi-free-bridge relay: warp hot exit repair failed — ${hot.reason ?? "unknown"}\n`,
					);
				}
				return;
			}
		}
		const recycle = await postRecycle(config);
		if (!recycle.accepted) return;
		warpRecycles += 1;
		process.stderr.write(
			`pi-free-bridge relay: warp exit recycled (fresh egress IP) after a warp 429\n`,
		);
	} catch (err) {
		const reason = err && err.message ? err.message : String(err);
		if (!warpRecycleUnavailableWarned) {
			warpRecycleUnavailableWarned = true;
			process.stderr.write(
				`pi-free-bridge relay: warp auto-recycle unavailable (${reason}) — continuing without it
`,
			);
		} else {
			process.stderr.write(`pi-free-bridge relay: warp auto-recycle attempt failed — ${reason}
`);
		}
	} finally {
		warpRecycleInFlight = false;
	}
}

/** Reduce a `/health` snapshot to what the rotation poll reads. One read serves
 *  both answers the poll needs: the exit NAMES the confirmation helper compares
 *  and the usable count the manual sweep reports, so no rotation reads the proxy
 *  twice per poll. A snapshot already treats every failure (refused, timeout,
 *  non-2xx, unparseable body) as "no report", so the poll keeps waiting and
 *  eventually falls back to the original 429. */
function healthFromSnapshot(snapshot) {
	if (!snapshot) return undefined;
	return {
		recycling: snapshot.recycling === true,
		exits: Array.isArray(snapshot.exits) ? snapshot.exits.map((exit) => exit.id) : [],
	};
}

/** Wait until nothing is being delivered over the warp tunnel, because the
 *  POST that follows tears the tunnel down. No clock on the wait itself — only
 *  the valve, which is there for a stream that hung, not for a peer that is
 *  slow. Returns whether the rotation may proceed.
 *  `client` is the request that asked for the rotation. If it left, nobody is
 *  waiting for the resend, so rotating up to two minutes later would only cost
 *  the other tenants their own retry. */
async function drainBeforeRotation(client, clock) {
	if (deliveringWarpStreams <= 0) return true;
	const startedAt = Date.now();
	// S1 (ladder-refill): the valve is no longer a constant the request cannot
	// afford. With a budget, the wait is capped by what the request has left
	// after the reserve, so the answer we already hold can still be delivered.
	const valveMs = clock ? clock.drainValveMs() : drainValveMs;
	const valve = startedAt + valveMs;
	let valveHit = false;
	while (deliveringWarpStreams > 0) {
		if (client && client.gone) {
			process.stderr.write(
				`pi-free-bridge relay: client left ${Date.now() - startedAt}ms into the drain wait — not rotating\n`,
			);
			return false;
		}
		if (Date.now() >= valve) {
			valveHit = true;
			break;
		}
		await new Promise((resolve) => setTimeout(resolve, DRAIN_POLL_MS));
	}
	const stuck = valveHit ? `, ${deliveringWarpStreams} still delivering — valve hit` : "";
	process.stderr.write(
		`pi-free-bridge relay: waited ${Date.now() - startedAt}ms for in-flight warp responses before rotating${stuck}\n`,
	);
	if (clock && valveHit) {
		logWarpEvent("ladder_deadline_hit", {
			stage: "drain",
			waitedMs: Date.now() - startedAt,
			valveMs: Math.round(valveMs),
			remainingMs: Math.round(clock.remainingMs()),
			stillDelivering: deliveringWarpStreams,
		});
	}
	return true;
}

/** Rotate the warp exit and wait until the rotation is CONFIRMED (S6). Returns
 *  `{ rotated, usable }` — true only when confirmed, because an unconfirmed
 *  rotation must not buy a resend (the resend would leave through the same burnt
 *  IP and burn the one attempt), plus the usable exit count observed on the last
 *  read, which is the number the manual sweep reports for its step.
 *  Concurrency: a rotation already in flight belongs to another handler, and
 *  the correct degradation is today's behaviour (deliver the 429) rather than
 *  stacking POSTs on the proxy.
 *
 *  `snapshot` is an optional pool read the caller already made: the manual sweep
 *  reads the pool to choose its cheapest step, and that same read is the
 *  pre-POST snapshot the confirmation compares against, so the rotation never
 *  reads the proxy twice for one answer.
 *  `clock` is the calling request's ladder budget (S1): it caps the drain wait,
 *  so a rotation asked for by a request is never allowed to hold that request
 *  past its own deadline. A caller with no clock (the background repair, the
 *  manual sweep) keeps the plain valve it always had. */
/** T2/T3 wiring helpers: the egress addresses of the exits currently listed,
 *  keyed by exit id. Reading `/exits` is the bridge's own ledger business — the
 *  proxy is never told which addresses are burnt. */
async function warpExitIpMap(config, now = Date.now()) {
	const entries = await readWarpExitsDetail(config, now, { fresh: true });
	const map = new Map();
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (entry && entry.id) map.set(entry.id, quotaEgressKey(entry.ip));
	}
	return map;
}

/** T2/T3: after the pool confirms a replacement, read the fresh exit's egress
 *  and compare it with the exit that left and with the parked ledger. Any side
 *  unknown is not a rejection. Returns the facts the history record keeps. */
async function judgeFreshEgress(config, { previousIps, freshExitId, beforeIds, now = Date.now() }) {
	const afterEntries = await readWarpExitsDetail(config, now, { fresh: true });
	const fresh =
		Array.isArray(afterEntries) && freshExitId
			? afterEntries.find((entry) => entry.id === freshExitId)
			: undefined;
	const freshIp = fresh ? quotaEgressKey(fresh.ip) : undefined;
	const afterIds = Array.isArray(afterEntries)
		? new Set(afterEntries.map((entry) => entry && entry.id).filter(Boolean))
		: undefined;
	const exitBefore = afterIds ? (beforeIds ?? []).find((id) => !afterIds.has(id)) : undefined;
	const previousIp = exitBefore ? previousIps.get(exitBefore) : undefined;
	let rejection = freshExitRejection({ previousIp, freshIp, ledger: quotaLedger, now });
	if (!rejection && freshIp) {
		for (const [id, ip] of previousIps) {
			if (id !== freshExitId && ip === freshIp) {
				rejection = "same_ip";
				break;
			}
		}
	}
	return { rejection, exitBefore, previousIp, freshIp };
}

async function runWarpRotation(config, client, snapshot, clock) {
	// A rotation already in flight belongs to another handler: a second POST
	// would rotate the exit out from under that handler's in-flight resend and
	// hand this request a stream nobody can serve. The original 429 is the honest
	// answer. This is single-flight, not a clock: S12 removed the cool-down that
	// used to keep a burst of 429s from rotating twice.
	if (warpRecycleInFlight) {
		logWarpEvent("rotate_skipped", { reason: "in_flight" });
		return { rotated: false };
	}
	if (!config.warpProxy) {
		logWarpEvent("rotate_skipped", { reason: "no_proxy" });
		return { rotated: false };
	}

	if (!(await drainBeforeRotation(client, clock))) {
		logWarpEvent("rotate_skipped", {
			reason: "drain_refused",
			delivering: deliveringWarpStreams,
		});
		return { rotated: false };
	}
	// The drain is an await: another handler may have recycled meanwhile.
	if (warpRecycleInFlight) {
		logWarpEvent("rotate_skipped", { reason: "in_flight" });
		return { rotated: false };
	}
	warpRecycleInFlight = true;
	// This rotation pays for the 429s that asked for it.
	logWarpEvent("rotate_start", { streak: warp429Streak, delivering: deliveringWarpStreams });
	warp429Streak = 0;
	let usable;
	try {
		// Snapshot BEFORE the POST: the exit list is the only observable proof
		// that an exit was actually replaced.
		const before = snapshot ?? (await readWarpSnapshot(config));
		// T2/T3: the old egress addresses are read before the pool changes, so the
		// fresh exit can be compared with the one that left.
		const previousIps = await warpExitIpMap(config);
		const finishRotation = async (info) => {
			const judge = await judgeFreshEgress(config, {
				previousIps,
				freshExitId: info.freshExitId,
				beforeIds: exitIds(before),
			});
			recordWarpRotation({
				at: Date.now(),
				status: judge.rejection ? "rejected" : "ok",
				...(info.via ? { via: info.via } : {}),
				...(judge.exitBefore ? { exit_before: judge.exitBefore } : {}),
				...(info.freshExitId ? { exit_after: info.freshExitId } : {}),
				...(judge.previousIp ? { ip_before: judge.previousIp } : {}),
				...(judge.freshIp ? { ip_after: judge.freshIp } : {}),
				...(judge.rejection ? { error: judge.rejection } : {}),
			});
			if (judge.rejection) {
				logWarpEvent("rotate_rejected", {
					reason: judge.rejection,
					...(info.via ? { via: info.via } : {}),
					...(judge.freshIp ? { ip_after: judge.freshIp } : {}),
				});
				return {
					rotated: false,
					accepted: true,
					usable: info.usable,
					reason: judge.rejection,
					...(info.via ? { via: info.via } : {}),
				};
			}
			logWarpEvent("rotate_ok", {
				recycles: warpRecycles,
				...(info.via ? { via: info.via } : {}),
			});
			return {
				rotated: true,
				accepted: true,
				usable: info.usable,
				...(info.freshExitId ? { newExit: info.freshExitId } : {}),
				...(info.via ? { via: info.via } : {}),
			};
		};
		// S1/S2: a parked exit is retired by name and replaced hot when the proxy
		// declares both verbs; the healthy exits keep serving and no recycle POST
		// is sent. A refusal before anything was retired falls back to the recycle.
		const hot = await hotRetireParkedExits(config, before);
		if (hot.handled && !hot.fallback) {
			if (hot.skipped) {
				return { rotated: false, accepted: false, usable, via: "hot_exit", reason: "short_park" };
			}
			if (!hot.ok) {
				return {
					rotated: false,
					accepted: hot.retired.length > 0,
					usable,
					via: "hot_exit",
					reason: hot.reason,
				};
			}
			// A retired exit with drain=true deliberately stays listed as `draining`
			// while its streams finish; the confirmation is the fresh usable exit,
			// not the disappearance of the removed id.
			const replaced = await waitForPoolReplacement(config, before, [], client, {
				requireUsableNew: true,
				clock,
			});
			if (replaced.changed) {
				return await finishRotation({ freshExitId: replaced.newExit, usable: replaced.usable, via: "hot_exit" });
			}
			if (replaced.reason === "client_gone") {
				logWarpEvent("rotate_abandoned", {
					reason: replaced.reason,
					recycles: warpRecycles,
					via: "hot_exit",
				});
				return {
					rotated: false,
					accepted: true,
					abandoned: true,
					usable: replaced.usable,
					via: "hot_exit",
				};
			}
			logWarpEvent("rotate_failed", { reason: replaced.reason || "not_confirmed", via: "hot_exit" });
			return { rotated: false, accepted: true, usable: replaced.usable, via: "hot_exit" };
		}
		const recycle = await postRecycle(config);
		if (!recycle.accepted) return { rotated: false };
		warpRecycles += 1;

		// A rotation is ACCEPTED before the pool changes: the proxy publishes the new
		// exits minutes later. With a client waiting, the resend waits for that
		// change bounded by the request's own `clock` (or the rotation timeout when
		// the caller has no clock); the original 429 is still delivered when the
		// bound ends. A caller that passed no client has nothing to keep waiting
		// for, so it keeps the confirmation window this rotation always had.
		if (!client) {
			const previous = healthFromSnapshot(before);
			const deadline = Date.now() + rotationTimeoutMs;
			let seenRecycling = false;
			while (Date.now() < deadline) {
				const current = await readWarpSnapshot(config);
				const observed = usableExitCount(current);
				if (observed !== undefined) usable = observed;
				const state = healthFromSnapshot(current);
				if (state && state.recycling) seenRecycling = true;
				if (isRotationConfirmed(previous, state, seenRecycling)) {
					const freshExitId =
						current && Array.isArray(current.exits)
							? current.exits.map((exit) => exit.id).find((id) => !exitIds(before).includes(id))
							: undefined;
					return await finishRotation({ freshExitId, usable });
				}
				await new Promise((resolve) => setTimeout(resolve, rotationPollMs));
			}
			logWarpEvent("rotate_failed", { reason: "not_confirmed" });
			return { rotated: false, accepted: true, usable };
		}

		const replaced = await waitForPoolReplacement(config, before, exitIds(before), client, { clock });
		if (replaced.changed) {
			return await finishRotation({ freshExitId: replaced.newExit, usable: replaced.usable });
		}
		// The wait ended because the client left or the request budget ran out:
		// nothing is resent here. The rotation finishes in the proxy and the caller
		// delivers the original response (the captured 429) to any waiting client.
		logWarpEvent("rotate_abandoned", { reason: replaced.reason, recycles: warpRecycles });
		return { rotated: false, accepted: true, abandoned: true, usable: replaced.usable };
	} catch (err) {
		const reason = err && err.message ? err.message : String(err);
		process.stderr.write(`pi-free-bridge relay: warp rotation failed — ${reason}\n`);
		logWarpEvent("rotate_failed", { reason });
		return { rotated: false, usable };
	} finally {
		warpRecycleInFlight = false;
	}
}

/** S3: the rotation itself. Every caller that only asks "did it rotate?" keeps
 *  that answer; the manual sweep asks the richer `runWarpRotation` directly. */
export async function rotateWarpExit(config, client, clock) {
	// A rotation with a clock is a ladder round: it may only run while the window
	// still allows a re-enrollment. Without a clock it is the caller's explicit
	// rotation (a manual /recycle), which is never refused - it is only counted,
	// so the window sees every re-enrollment the pool actually paid for.
	if (clock && !enrollmentWindowOpen()) {
		logWarpEvent("refill_skipped", {
			reason: "enrollment_window",
			max: REFILL_MAX,
			windowMs: REFILL_WINDOW_MS,
			used: enrollmentsInWindow(),
		});
		return false;
	}
	const result = await runWarpRotation(config, client, undefined, clock);
	if (result.rotated) {
		const used = recordEnrollment();
		logWarpEvent("refill_ok", { used, max: REFILL_MAX, windowMs: REFILL_WINDOW_MS });
	}
	return result.rotated;
}

/** The `/health` read behind both the rotation poll and the manual sweep. It
 *  keeps the counters because attribution and the sweep's per-step usable count
 *  need more than exit names; `healthFromSnapshot` reduces it to what the
 *  rotation's confirmation helper compares. */
async function readWarpSnapshot(config, now = Date.now(), timeoutMs = 2_000) {
	try {
		const cap = Math.max(1, Math.min(2_000, Math.ceil(Number(timeoutMs) || 0)));
		const res = await fetch(warpHealthUrl(config.warpProxy, config.warpHealthPath), {
			signal: AbortSignal.timeout(cap),
		});
		if (!res.ok) return undefined;
		const body = await res.json();
		// S11: this read is also the capability read. The proxy declares whether it
		// has the structured exits route, and the relay never probes for it.
		const proxy = String(config.warpProxy ?? "").trim().replace(/\/+$/, "");
		if (proxy) recordWarpCapability(proxy, body, now);
		return warpExitSnapshot(body);
	} catch {
		return undefined;
	}
}

/** S6: learn which exit owns the tunnel this request just opened. The `served`
 *  counter is monotonic and belongs to the exit, so only its movement between a
 *  snapshot taken before our attempt and one taken after says a tunnel opened —
 *  and even then a single delta does not say WHOSE tunnel it was. The policy
 *  that keeps it honest lives in `updateTunnelExit`; this only feeds it the two
 *  facts it cannot get itself: the live delta and whether the exit we hold still
 *  exists.
 *
 *  A failure to read is not a contradiction, so the map is kept as it was: an
 *  unreadable `/health` must not cost a good attribution that will be needed on
 *  the next 429. */
async function noteWarpAttribution(config, before) {
	if (!before) return;
	const after = await readWarpSnapshot(config);
	if (!after) {
		logWarpEvent("attribution_unreadable", {});
		return;
	}
	const delta = servedDelta(before, after);
	// A vanished exit is not evidence about the tunnel, it is proof that the map
	// itself is stale: whatever replaced it gets learned from scratch, and the old
	// id is never pinned. That is the difference between a cache and a mistake.
	const replaced = tunnelExit !== undefined && delta.gone.includes(tunnelExit);
	const mapValid =
		tunnelExit !== undefined && !replaced && after.exits.some((candidate) => candidate.id === tunnelExit);
	const next = replaced
		? { exitId: delta.learned, decision: delta.learned ? "relearned" : "exit_gone" }
		: updateTunnelExit(tunnelExit, delta, { mapValid });
	const previous = tunnelExit;
	tunnelExit = next.exitId;
	if (next.decision === "kept" && previous === tunnelExit) return;
	logWarpEvent(`attribution_${next.decision}`, {
		exit: tunnelExit,
		...(previous ? { previous } : {}),
	});
}

/** S7: rotate ONE exit instead of the whole pool. The proxy stops handing work
 *  to the target, re-enrolls only that exit, and keeps serving through the
 *  other one — one enrollment instead of N, and the pool is never left empty.
 *
 *  The drain wait is reused on purpose: our own deliveries are multiplexed over
 *  the target too, so replacing it still kills the streams riding it. It is
 *  cheap in the case this exists for, because by the time a 429 is being
 *  diagnosed nothing of ours is still streaming.
 *
 *  A `202` is acceptance, and it is also the state: the proxy publishes the new
 *  state under the same lock that accepts the swap, so the body already carries
 *  the target `draining` and the other exit serving. The caller may NOT resend on
 *  it: the drained exit stays listed for minutes while the standby answers, so the
 *  ladder waits for the pool to change first (`waitForPoolReplacement`). `409` (no
 *  standby) and `404` (unknown exit) are real answers, and both mean "do not insist
 *  now" — with two exits a 409 says the other one is already down, so hammering
 *  would only burn enrollments while the gate is rate-limiting. */
export async function swapWarpExit(config, exitId, client) {
	const decision = decideWarpSwap({
		exitId,
		enabled: WARP_SWAP_ENABLED && warpSwapEnabledOverride,
		unavailable: warpSwapUnsupported,
		inFlight: warpSwapInFlight,
	});
	if (!decision.swap) {
		logWarpEvent("swap_skipped", { reason: decision.reason, exit: exitId });
		return { swapped: false, reason: decision.reason };
	}
	if (!config.warpProxy) {
		logWarpEvent("swap_skipped", { reason: "no_proxy", exit: exitId });
		return { swapped: false, reason: "no_proxy" };
	}
	if (!(await drainBeforeRotation(client))) {
		logWarpEvent("swap_skipped", { reason: "drain_refused", exit: exitId, delivering: deliveringWarpStreams });
		return { swapped: false, reason: "drain_refused" };
	}
	// The drain is an await: another handler may have started a swap meanwhile.
	if (warpSwapInFlight) {
		logWarpEvent("swap_skipped", { reason: "in_flight", exit: exitId });
		return { swapped: false, reason: "in_flight" };
	}
	warpSwapInFlight = true;
	logWarpEvent("swap_start", { exit: exitId, delivering: deliveringWarpStreams });
	try {
		const res = await fetch(`${config.warpProxy}/swap`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ exit: exitId }),
			signal: AbortSignal.timeout(10_000),
		});
		let body;
		try {
			body = await res.json();
		} catch {
			body = undefined;
		}
		const target = body && typeof body.target === "string" ? body.target : undefined;
		// Not every non-2xx is JSON, and the reason lives in `error`, never in
		// `reason`: that field does not exist in the contract. A 405 and a 501 answer
		// in plain text, and a 404 without our own `unknown_exit` error is a route
		// that does not exist. Those
		// are not exit problems, so retrying would be a routine for the life of the
		// process: the ladder steps aside once and stays aside.
		const unsupported =
			res.status === 405 ||
			res.status === 501 ||
			(res.status === 404 && !(body && body.error === "unknown_exit"));
		if (unsupported) {
			warpSwapUnsupported = true;
			if (!warpSwapUnsupportedWarned) {
				warpSwapUnsupportedWarned = true;
				process.stderr.write(
					`pi-free-bridge relay: this proxy has no /swap (HTTP ${res.status}) — the targeted swap is off, rotating hard instead\n`,
				);
			}
			logWarpEvent("swap_unavailable", { status: res.status, exit: exitId });
			return { swapped: false, reason: "unavailable", status: res.status };
		}
		// `ok:false` is the proxy saying nothing happened: a swap or a recycle is
		// already in flight and this one was refused. A 202 alone is not enough to
		// call it accepted, and neither is an exit in `cooldown` — a target in
		// cooldown is rejected as `no_standby`, so it can never prove a swap
		// started. Only `ok` and the 202 that carries it do that.
		const blocked = res.status === 202 && Boolean(body && body.ok === false);
		if (res.status === 202 && !blocked) {
			warpSwaps += 1;
			logWarpEvent("swap_ok", { exit: exitId, target });
			return { swapped: true, target };
		}
		const reason = blocked
			? typeof body.error === "string" && body.error
				? body.error
				: "blocked"
			: res.status === 409
				? "no_standby"
				: res.status === 404
					? "unknown_exit"
					: `HTTP ${res.status}`;
		if (res.status !== 409 && res.status !== 404) {
			process.stderr.write(`pi-free-bridge relay: warp swap failed — HTTP ${res.status}\n`);
		}
		logWarpEvent("swap_refused", { exit: exitId, status: res.status, reason });
		return { swapped: false, reason, status: res.status, target };
	} catch (err) {
		const reason = err && err.message ? err.message : String(err);
		process.stderr.write(`pi-free-bridge relay: warp swap failed — ${reason}\n`);
		logWarpEvent("swap_failed", { exit: exitId, reason });
		// Not armed: a transport error says nothing about the proxy's state.
		return { swapped: false, reason };
	} finally {
		warpSwapInFlight = false;
	}
}

/** S5/S7/S10: one resend, only after a confirmed rotation, and always on the
 *  warp egress — the fresh IP lives there whatever order the chain used. Never
 *  a loop: the attempt happens once and only a non-error answer is adopted.
 *  Every refused resend — the same 429, a 5xx, or a 4xx from the fresh exit —
 *  hands back the original 429 byte-exact with its real status on stderr, so a
 *  real rate limit is never hidden behind a different error. Returns what it
 *  delivered and the egress that delivered it; `egress` is undefined when the
 *  original comes back, because then the original's own egress still stands. */
function rebuildOriginal(original) {
	const headers = {};
	if (original.contentType) headers["content-type"] = original.contentType;
	// S22: the delivered 429 is byte-exact WITH its `retry-after`, because that
	// header is the only number the client can act on.
	if (original.retryAfter) headers["retry-after"] = original.retryAfter;
	return {
		egress: undefined,
		response: new Response(original.body, { status: original.status, headers }),
	};
}

/** Retire ONE exit by name (S2 of the proxy contract). `drain=true` is the
 *  default and the deliberate choice: the proxy stops giving the exit new work
 *  and lets its live streams finish before closing the tunnel, so the other
 *  exits keep serving while this one leaves. Never called unless the proxy
 *  declared `capabilities.exit_control.remove === true`. */
export async function retireWarpExit(config, exitId) {
	if (!exitId) return { retired: false, reason: "unknown_exit" };
	if (!config.warpProxy) return { retired: false, reason: "no_proxy" };
	logWarpEvent("exit_remove_start", { exit: exitId });
	try {
		const res = await fetch(
			`${config.warpProxy}/exit/${encodeURIComponent(exitId)}?drain=true`,
			{
				method: "DELETE",
				signal: AbortSignal.timeout(10_000),
			},
		);
		let body;
		try {
			body = await res.json();
		} catch {
			body = undefined;
		}
		if (res.status === 202 && !(body && body.ok === false)) {
			const desired = Number.isInteger(body?.desired) ? body.desired : undefined;
			const removed = typeof body?.removed === "string" ? body.removed : exitId;
			logWarpEvent("exit_remove_ok", {
				exit: exitId,
				removed,
				...(desired !== undefined ? { desired } : {}),
			});
			return { retired: true, removed, desired };
		}
		const reason =
			body && typeof body.error === "string" && body.error
				? body.error
				: res.status === 404
					? "unknown_exit"
					: res.status === 409
						? "op_in_progress"
						: res.status === 500
							? "state_write_failed"
							: `HTTP ${res.status}`;
		if (res.status !== 404 && res.status !== 409) {
			process.stderr.write(`pi-free-bridge relay: warp exit remove failed — HTTP ${res.status}\n`);
		}
		logWarpEvent("exit_remove_refused", { exit: exitId, status: res.status, reason });
		return { retired: false, reason, status: res.status };
	} catch (err) {
		const reason = err && err.message ? err.message : String(err);
		process.stderr.write(`pi-free-bridge relay: warp exit remove failed — ${reason}\n`);
		logWarpEvent("exit_remove_failed", { exit: exitId, reason });
		return { retired: false, reason };
	}
}

/** Ask for hot exits (S1 of the proxy contract). The enrollment is asynchronous:
 *  a 202 only accepts the request and the new exit appears in `/health`/`/exits`
 *  once enrolled, which the caller observes by polling. Never called unless the
 *  proxy declared `capabilities.exit_control.add === true`. */
export async function addWarpExits(config, count = 1) {
	if (!config.warpProxy) return { added: false, reason: "no_proxy" };
	logWarpEvent("exit_add_start", { requested: count });
	try {
		const res = await fetch(`${config.warpProxy}/exits`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ count }),
			signal: AbortSignal.timeout(10_000),
		});
		let body;
		try {
			body = await res.json();
		} catch {
			body = undefined;
		}
		if (res.status === 202 && !(body && body.ok === false)) {
			const requested = Number.isInteger(body?.requested) ? body.requested : count;
			const desired = Number.isInteger(body?.desired) ? body.desired : undefined;
			logWarpEvent("exit_add_ok", { requested, ...(desired !== undefined ? { desired } : {}) });
			return { added: true, requested, desired };
		}
		let reason;
		if (body && typeof body.error === "string" && body.error) reason = body.error;
		else if (res.status === 405 || res.status === 501) reason = "unavailable";
		else if (res.status === 400) reason = "bad_request";
		else reason = `HTTP ${res.status}`;
		if (res.status !== 405 && res.status !== 501) {
			process.stderr.write(`pi-free-bridge relay: warp exit add failed — HTTP ${res.status}\n`);
		}
		logWarpEvent("exit_add_refused", { status: res.status, reason });
		return { added: false, reason, status: res.status };
	} catch (err) {
		const reason = err && err.message ? err.message : String(err);
		process.stderr.write(`pi-free-bridge relay: warp exit add failed — ${reason}\n`);
		logWarpEvent("exit_add_failed", { reason });
		return { added: false, reason };
	}
}

/** Pure-ish policy (S1/S2/S4): retire every `cooldown` exit in the snapshot and
 *  ask for one replacement per retired exit, leaving every healthy exit alone.
 *  `handled:false` means the snapshot did not justify or allow the hot path (no
 *  parked exit, or a legacy build without both verbs), so the caller keeps its
 *  old recycle. `fallback:true` means the hot attempt failed and the legacy
 *  recycle is still the repair path, whether or not anything was retired. */
export async function hotRetireParkedExits(config, snapshot) {
	if (!hotExitCapable(snapshot)) return { handled: false, steps: [], retired: [] };
	const exitsInSnapshot = Array.isArray(snapshot.exits) ? snapshot.exits : [];
	const parked = exitsInSnapshot.filter((exit) => exit && exit.id && exit.state === "cooldown");
	if (parked.length === 0) return { handled: false, steps: [], retired: [], fallback: false };
	const poolPolicy = normalizeWarpPool(config.warpPool);
	const usableAfterPark = exitsInSnapshot.filter(
		(exit) => exit && exit.id && exit.state !== "cooldown" && exit.state !== "draining",
	).length;
	let replaced = 0;
	let skipped = 0;
	const steps = [];
	const retired = [];
	let reason;
	for (const exit of parked) {
		const remainingMs = exitParkRemainingMs(exit.id, undefined);
		const decision = replacePolicyForParkedExit({ remainingMs, usableAfterPark, pool: poolPolicy });
		if (!decision.replace) {
			skipped += 1;
			steps.push({
				action: "keep",
				exit: exit.id,
				outcome: "skipped",
				reason: decision.reason,
				...(remainingMs !== undefined ? { remainingMs } : {}),
			});
			continue;
		}
		if (replaced >= poolPolicy.maxReplacesPerTick) {
			skipped += 1;
			steps.push({
				action: "keep",
				exit: exit.id,
				outcome: "skipped",
				reason: "tick_cap",
				...(remainingMs !== undefined ? { remainingMs } : {}),
			});
			continue;
		}
		const remove = await retireWarpExit(config, exit.id);
		steps.push({
			action: "remove",
			exit: exit.id,
			outcome: remove.retired ? "accepted" : remove.reason === "unavailable" ? "degraded" : "refused",
			...(remove.reason ? { reason: remove.reason } : {}),
		});
		if (!remove.retired) {
			reason = remove.reason;
			break;
		}
		retired.push(exit.id);
		replaced += 1;
		const add = await addWarpExits(config, 1);
		steps.push({
			action: "add",
			exit: exit.id,
			...(add.desired !== undefined ? { desired: add.desired } : {}),
			outcome: add.added ? "accepted" : add.reason === "unavailable" ? "degraded" : "refused",
			...(add.reason ? { reason: add.reason } : {}),
		});
		if (!add.added) {
			reason = add.reason;
			break;
		}
	}
	const ok = steps.length > 0 && steps.every((step) => step.outcome === "accepted");
	// Policy kept every parked exit: not a failure and not a fallback — the
	// caller must not recycle the pool for a park that is about to expire.
	if (retired.length === 0 && skipped > 0) {
		logWarpEvent("hot_exit_skipped", { skipped, steps: steps.length });
		return { handled: true, ok: true, skipped: true, steps, retired: [], fallback: false };
	}
	if (ok) logWarpEvent("hot_exit_ok", { retired, steps: steps.length });
	else logWarpEvent("hot_exit_failed", { retired, ...(reason ? { reason } : {}) });
	return {
		handled: true,
		ok,
		steps,
		retired,
		fallback: !ok,
		...(reason ? { reason } : {}),
	};
}

/** Change the WARP proxy's pool size. The target is always persisted in the
 *  proxy config, preserving every other key, so a restart keeps it. When the
 *  running proxy declares `capabilities.exit_control.add && remove`, the change
 *  is also applied in hot: grow with `POST /exits`, shrink by retiring exits
 *  with `DELETE /exit/<id>?drain=true` until the proxy reports the target
 *  `desired`. A legacy, stopped or unreachable proxy keeps the config-only
 *  behavior and the result says so instead of pretending the pool changed. */
export async function resizeWarpPool(config, size) {
	const chosen = normalizeWarpMaxExits(size);
	if (!chosen || chosen > MAX_WARP_TUNING_VALUE) {
		return {
			ok: false,
			title: "Tamaño de pool inválido",
			lines: [`Tiene que ser un entero entre 1 y ${MAX_WARP_TUNING_VALUE}. Nada cambió.`],
		};
	}
	const written = writeWarpPoolSize(chosen, config?.warpPoolConfigPath);
	if (!written.ok) return written;
	const savedLine = `Config del proxy WARP guardada con pool_size ${chosen}.`;
	if (normalizeWarpMode(config?.warpMode) === "off") {
		return {
			...written,
			lines: [`${savedLine} El proxy WARP está apagado; se aplica cuando arranque.`],
		};
	}
	const health = await readWarpProxyHealth(config);
	if (!health) {
		return {
			ok: true,
			title: written.title,
			lines: [`${savedLine} El proxy WARP no respondió; se aplica cuando arranque o reinicie.`],
		};
	}
	const control = warpExitControl(health);
	const current = normalizeWarpMaxExits(health?.desired) ?? normalizeWarpMaxExits(health?.pool_size);
	if (!control || !control.add || !control.remove || current === undefined) {
		return {
			ok: true,
			title: written.title,
			lines: [`${savedLine} Este proxy WARP no permite cambiar el pool en caliente; se aplica cuando reinicie.`],
		};
	}
	if (current === chosen) {
		return {
			ok: true,
			title: `Pool del proxy WARP en ${chosen}`,
			lines: [`El proxy WARP ya trabaja con ${chosen} ${chosen === 1 ? "salida" : "salidas"}.`],
		};
	}
	if (current < chosen) {
		const delta = chosen - current;
		const added = await addWarpExits(config, delta);
		if (!added.added) {
			return {
				ok: false,
				title: "No se pudo ampliar el pool en caliente",
				lines: [`${savedLine} El proxy sigue con ${current} salidas (${added.reason ?? "sin detalle"}).`],
			};
		}
		warpExitsDetailCache = undefined;
		const desired = Number.isInteger(added.desired) ? added.desired : chosen;
		return {
			ok: desired === chosen,
			title: `Pool del proxy WARP en ${chosen}`,
			lines: [`Se pidieron ${delta} salidas nuevas en caliente (${current} → ${desired}).`],
		};
	}
	const removed = [];
	let desired = current;
	let reason;
	const seen = new Set();
	while (desired > chosen && removed.length <= MAX_WARP_TUNING_VALUE) {
		const fresh = await readWarpProxyHealth(config);
		if (!fresh) {
			reason = "el proxy no respondió";
			break;
		}
		const entries = (warpExitSnapshot(fresh)?.exits ?? []).filter((exit) => exit.id && !seen.has(exit.id));
		const candidate =
			entries.find((exit) => exit.state && exit.state !== "healthy" && exit.state !== "in_use") ?? entries[0];
		if (!candidate) {
			reason = "no hay salidas disponibles para quitar";
			break;
		}
		const retired = await retireWarpExit(config, candidate.id);
		if (!retired.retired) {
			reason = retired.reason ?? "rechazado";
			break;
		}
		seen.add(candidate.id);
		removed.push(candidate.id);
		desired = Number.isInteger(retired.desired) ? retired.desired : desired - 1;
	}
	warpExitsDetailCache = undefined;
	if (desired !== chosen) {
		return {
			ok: false,
			title: "No se pudo reducir el pool en caliente",
			lines: [`${savedLine} El proxy quedó con ${desired} salidas (${reason ?? "sin detalle"}).`],
		};
	}
	return {
		ok: true,
		title: `Pool del proxy WARP en ${chosen}`,
		lines: [`Se quitaron ${removed.length} ${removed.length === 1 ? "salida" : "salidas"} en caliente (${current} → ${chosen}).`],
	};
}

/** The exit ids of a snapshot, in pool order. The waits below compare sets of
 *  ids, and a failed read has no ids to compare. */
function exitIds(snapshot) {
	return snapshot && Array.isArray(snapshot.exits) ? snapshot.exits.map((exit) => exit.id) : [];
}

/** Pure: the pool has ACTUALLY replaced what a step drained when every drained id
 *  is gone from `exits[]` AND an id that was not in the pool before the step is
 *  present. Returns that fresh id, or `undefined` while the pool still shows the
 *  old one. One condition is not enough: an accepted swap keeps the drained exit
 *  listed as `draining` for minutes while the STANDBY serves, so a resend sent on
 *  a new id alone can still ride an exit the step did not replace, and an exit
 *  list that merely lost the drained id is a pool that came back short. */
function replacedExit(before, current, drained, { requireUsableNew = false } = {}) {
	if (!current || !Array.isArray(current.exits)) return undefined;
	const known = new Set(exitIds(before));
	const gone = new Set(drained ?? []);
	const ids = current.exits.map((exit) => exit.id);
	if (ids.some((id) => gone.has(id))) return undefined;
	const freshIds = ids.filter((id) => !known.has(id));
	if (freshIds.length === 0) return undefined;
	if (!requireUsableNew) return freshIds[0];
	const freshSet = new Set(freshIds);
	const ready = current.exits.find(
		(exit) =>
			freshSet.has(exit.id) && (exit.state === undefined || ELIGIBLE_WARP_EXIT_STATES.has(exit.state)),
	);
	return ready ? ready.id : undefined;
}

/** Wait until the pool has changed for real, because the resend that follows must
 *  be SERVED by the exit the step enrolled and not by the standby the drained one
 *  left behind. Live evidence (2026-11-05, 21:46-21:49): a swap was accepted, the
 *  resend left while the drained exit was still out and the standby answered it,
 *  and the pool was whole again with a NEW id only ~3 minutes later — the first
 *  request served by that id was the next one.
 *
 *  The wait never outlives the request it is serving: when the caller passes the
 *  request's ladder `clock` in `options`, the wait stops as soon as
 *  `clock.usableMs()` is spent — the same budget that bounds the drain and the
 *  rounds, with the reserve kept back for delivering the answer already in
 *  hand. A caller without a clock (the background repair, the manual sweep)
 *  keeps `rotationTimeoutMs` as its bound. `client.gone` still stops the wait
 *  immediately when the client leaves.
 *
 *  A wait that ends because the client left or the budget ran out is NOT
 *  evidence about the exit: the deferred judgement (`judgeStrandedWarpSwap`)
 *  stays the only thing that measures stranding, on the next ladder run, by
 *  usable-exit count. */
async function readWarpSnapshotWithinBudget(config, budgetMs) {
	const waitMs = Math.max(1, Math.min(2_000, Math.ceil(budgetMs)));
	let timer;
	try {
		return await Promise.race([
			readWarpSnapshot(config, Date.now(), waitMs),
			new Promise((resolve) => {
				timer = setTimeout(() => resolve(undefined), waitMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function waitForPoolReplacement(config, before, drained, client, options = {}) {
	const { clock } = options;
	const deadline = clock ? undefined : Date.now() + rotationTimeoutMs;
	const remainingMs = () => (clock ? clock.usableMs() : Math.max(0, deadline - Date.now()));
	let usable;
	for (;;) {
		if (client && client.gone) return { changed: false, reason: "client_gone", usable };
		const leftBefore = remainingMs();
		if (leftBefore <= 0) return { changed: false, reason: "timeout", usable };
		const current = await readWarpSnapshotWithinBudget(config, leftBefore);
		// The read itself can consume the last of the budget: once it is spent,
		// neither a fresh exit nor a resend is worth anything to the client.
		if (remainingMs() <= 0) return { changed: false, reason: "timeout", usable };
		const observed = usableExitCount(current);
		if (observed !== undefined) usable = observed;
		const fresh = replacedExit(before, current, drained, options);
		// A client that left during the read must not spend the resend, even when the
		// pool happened to change in the same window.
		if (fresh && !(client && client.gone)) return { changed: true, newExit: fresh, usable };
		const left = remainingMs();
		if (left <= 0) return { changed: false, reason: "timeout", usable };
		await new Promise((resolve) => setTimeout(resolve, Math.min(rotationPollMs, Math.max(1, left))));
	}
}

/** S5: the one attempt a fresh exit buys. Three answers: the adopted response
 *  (`{ egress, response }`), the fresh exit's own 429 as `{ refused }` — S28's
 *  last real refusal, whose `retry-after` is the only number the client can act
 *  on — or `undefined` when that attempt produced no response at all, or one
 *  that must not replace the 429 already in hand. The caller decides what is
 *  worth trying next; the original 429 stays the fallback either way. */
async function resendWarpOnce(config, pathname, body, original, via) {
	// S6: the same window, on the resend. After a swap the tunnel is a NEW exit,
	// so the map relearns from this attempt instead of keeping the id that was
	// just replaced.
	const before = await readWarpSnapshot(config);
	let attempt;
	try {
		attempt = await egressFetch(config, pathname, { body: JSON.stringify(body) }, "warp");
	} catch (err) {
		const reason = err && err.message ? err.message : String(err);
		process.stderr.write(`pi-free-bridge relay: warp resend after ${via} failed — ${reason}\n`);
		logWarpEvent("resend_failed", { reason, via });
		return undefined;
	}

	if (attempt.status < 400) {
		warp429Streak = bumpWarp429Streak(warp429Streak, attempt.status, "warp");
		warpResends += 1;
		process.stderr.write(
			`pi-free-bridge relay: warp resend after ${via} delivered ${attempt.status} on the fresh exit IP\n`,
		);
		logWarpEvent("resend_ok", { status: attempt.status, egress: "warp", resends: warpResends, via });
		return { egress: "warp", response: attempt };
	}

	// A 429 from the fresh exit is exit evidence like any other warp 429, so the
	// same helper the loop uses must count it; otherwise a second burnt exit
	// under-reports the streak and the next burst rotates late.
	warp429Streak = bumpWarp429Streak(warp429Streak, attempt.status, "warp");
	if (attempt.status !== 429) {
		// Not a refusal of the same kind: a 4xx/5xx from the fresh exit is never
		// handed to the client in place of the 429, so the original stays the
		// fallback.
		await attempt.arrayBuffer(); // drain for connection reuse
		process.stderr.write(
			`pi-free-bridge relay: warp resend after ${via} got ${attempt.status} — delivering the original ${original.status}\n`,
		);
		logWarpEvent("resend_refused", { status: attempt.status, delivered: original.status, via });
		return undefined;
	}
	await noteWarpAttribution(config, before);
	// S28: the resend's own 429 IS the last real refusal, so its bytes and its
	// `retry-after` are what the client must get. It comes back in the original's
	// shape, so it is delivered by the one place that rebuilds a 429
	// (`rebuildOriginal`) — and a rotation that never confirms delivers THIS
	// window instead of the one round 1 measured.
	const refused = {
		status: attempt.status,
		contentType: attempt.headers.get("content-type"),
		retryAfter: attempt.headers.get("retry-after"),
		retryAfterMs: parkDurationMs(attempt.headers.get("retry-after")),
		body: Buffer.from(await attempt.arrayBuffer()),
	};
	process.stderr.write(
		`pi-free-bridge relay: warp resend after ${via} got 429 — it is the refusal the client gets\n`,
	);
	logWarpEvent("resend_refused", { status: attempt.status, via });
	return { refused };
}

// ---------------------------------------------------------------------------
// The in-request refill loop (ladder-refill S4, S5, S6)
// ---------------------------------------------------------------------------
//
// Round 1 spends the pool the request already has, and every attributable 429
// parks its egress. What is left of the pool can then be parked end to end, and
// an attempt there only buys a refusal the ledger already predicted. So the
// ladder does not spend it: it spends the time on another recycle round instead,
// and repeats that for as long as the request's own clock can still pay for one
// (S4). The moment it cannot, the LAST 429 the ladder captured goes out
// byte-exact (S28, S6).
//
// Nothing here starts unless the ledger already held a live park when the
// request began (S5, L1): a pool that was not known to be burnt is no evidence
// that rotating helps, and that is the case every other ladder test pins. The
// precondition is read once, before round 1, so a park this request creates can
// never be the reason it changes its own shape.

/** The pool a round produced, in the ladder's own order. A failed read is no
 *  evidence of a clean egress, which is the safe answer: nothing is attempted. */
async function publishedPool(config, now = Date.now()) {
	if ((await warpExitsCapability(config, now)) !== "structured") return undefined;
	// `fresh` on purpose: the round may have enrolled exits, and the cached list
	// is the pool from before it ran.
	const entries = await readWarpExitsDetail(config, now, { fresh: true });
	if (!Array.isArray(entries)) return undefined;
	return orderedWarpExits(entries, now);
}

/** The ladder after round 1, when the pool is known to be burnt: rotate, ask the
 *  pool what it produced, and attempt only what the ledger does not already hold
 *  as refused. Bounded by the request's clock, never by a round count. */
async function refillRotationRounds(config, pathname, body, original, client, clock) {
	let refusal = original;
	let round = 0;
	let stop = "completed";
	// One record per ladder run, written on every exit path, so /health can show
	// what the last storm actually did: how many rounds it afforded, what each one
	// cost on this machine, and why it stopped.
	const finish = (outcome) => {
		lastLadder = {
			at: Date.now(),
			rounds: round,
			stop,
			outcome,
			elapsedMs: Math.round(clock.elapsedMs()),
			budgetMs: clock.budgetMs,
			estimateMs: clock.estimateMs,
			enrollmentsUsed: enrollmentsInWindow(),
		};
		return outcome;
	};
	for (;;) {
		// A client that left is nobody to answer, and its dead connection is not a
		// reason to spend another round.
		if (client && client.gone) {
			stop = "client_gone";
			break;
		}
		if (!clock.mayStartRound()) {
			// S6: the refusal to start a round names what was left and what it would
			// have cost, so a human can tune the budget from evidence.
			stop = "deadline";
			logWarpEvent("ladder_deadline_hit", {
				stage: "ladder",
				remainingMs: Math.round(clock.remainingMs()),
				estimateMs: clock.estimateMs,
				round,
			});
			break;
		}
		round += 1;
		const startedAt = clock.elapsedMs();
		const rotated = await rotateWarpExit(config, client, clock);
		const elapsedMs = Math.max(0, clock.elapsedMs() - startedAt);
		// The measurement replaces the guess: from here on the ladder knows what a
		// round costs on this machine, and that is what the next refusal reads.
		clock.observe(elapsedMs);
		if (client && client.gone) {
			stop = "client_gone";
			break;
		}

		const pool = await publishedPool(config);
		const clean = (pool ?? []).filter((exit) => !isEgressParked(quotaLedger, exit.ip, Date.now()));
		const chosen = clean[0];
		// S6: one line per finished round: its index, what it cost, the egress it
		// will spend an attempt on (if any) and how much of the pool is parked.
		logWarpEvent("ladder_round", {
			round,
			elapsedMs: Math.round(elapsedMs),
			...(chosen ? { exit: chosen.id } : {}),
			parked: (pool ?? []).length - clean.length,
		});

		if (chosen) {
			// S4: the attempt carries the clean exit's credential, because only a named
			// credential proves which address served the request and could park it.
			const attempt = await freeRoundAttempt(config, pathname, body, chosen);
			if (attempt && attempt.delivered) return finish({ egress: "warp", response: attempt.delivered });
			if (attempt && attempt.refused) refusal = attempt.refused;
		}
		// A rotation that did not confirm is never posted a second time: today's
		// ladder does not, and the deadline is for rounds that can still pay off.
		if (!rotated) {
			stop = enrollmentWindowOpen() ? "rotation_not_confirmed" : "enrollment_window";
			break;
		}
	}
	return finish({ egress: "warp", response: rebuildOriginal(refusal).response });
}

export async function resendAfterRotation(config, pathname, body, original, client, ladder = {}) {
	// S4/S5: with a burnt pool in the ledger the tail of the ladder becomes the
	// refill loop; without it this is exactly the function it always was.
	const { clock, refill = false } = ladder;
	if (clock && refill) return refillRotationRounds(config, pathname, body, original, client, clock);
	if (!(await rotateWarpExit(config, client, clock))) {
		process.stderr.write(
			`pi-free-bridge relay: warp rotation not confirmed — delivering the original ${original.status}\n`,
		);
		logWarpEvent("resend_skipped", { reason: "rotation_not_confirmed" });
		return rebuildOriginal(original);
	}
	const resend = await resendWarpOnce(config, pathname, body, original, "rotation");
	if (!resend) return rebuildOriginal(original);
	// S28: the rotation's resend is the LAST attempt of the episode, so its own
	// refusal is what the client gets — never a window measured before it ran.
	if (resend.refused) return { egress: "warp", response: rebuildOriginal(resend.refused).response };
	return resend;
}

/** Pure: how many exits could serve new work in this snapshot. The pool's own
 *  `healthy` counter is the honest source; a proxy that publishes no count at
 *  all leaves the listed exits as the best available answer. */
function usableExitCount(snapshot) {
	if (!snapshot) return undefined;
	if (Number.isInteger(snapshot.healthy)) return snapshot.healthy;
	if (Array.isArray(snapshot.exits)) return snapshot.exits.length;
	return undefined;
}

/** S14: judge the drain of the PREVIOUS swap, on the next ladder run and never
 *  inline. A real drain takes up to 120s (measured `20:37:18` asked ->
 *  `20:39:18` drained), so any wait inside the request that ate the 429 would
 *  label a perfectly healthy swap as stranded — that is exactly what the
 *  10s budget did. The evidence is a COUNT of usable exits, never the drained
 *  id: a re-enrolment publishes a new id (E7), so identity would read a healthy
 *  replacement as a stranding and suspend the swap after two ordinary swaps.
 *
 *  - fewer usable exits than when the swap went out -> one stranding;
 *  - the same number or more, even with brand-new ids -> it settled, streak
 *    resets;
 *  - `/health` cannot be read, or a swap is still in flight -> no verdict yet,
 *    the count stays remembered for the next pass (neither is evidence of a lost
 *    exit).
 *
 *  A stranding is also this run's answer to "may I spend another swap?": no.
 *  Draining a second exit for a pool that never replaced the first only spends
 *  enrollments, so the run hands the recovery to the recycle instead. The
 *  verdict is consumed here, so it counts once.
 *
 *  Two consecutive strandings mean the pool cannot replace what the ladder
 *  drains, so the ladder steps aside through the same state a proxy without
 *  `/swap` sets. The event name and the warning stay distinct on purpose: a
 *  stranded pool and a missing route are different failures, and whoever reads
 *  the log has to be able to tell them apart.
 *
 *  Returns whether this run counted a stranding. */
function judgeStrandedWarpSwap(snapshot) {
	const before = warpSwapPoolBefore;
	if (before === undefined || warpSwapInFlight) return false;
	const usable = usableExitCount(snapshot);
	if (usable === undefined) return false;
	warpSwapPoolBefore = undefined;
	if (usable >= before) {
		warpSwapStrandedStreak = 0;
		logWarpEvent("swap_settled", { usableBefore: before, usable });
		return false;
	}
	warpSwapStrandedStreak += 1;
	logWarpEvent("swap_stranded", { usableBefore: before, usable, stranded: warpSwapStrandedStreak });
	if (warpSwapStrandedStreak >= 2 && !warpSwapUnsupported) {
		warpSwapUnsupported = true;
		if (!warpSwapUnsupportedWarned) {
			warpSwapUnsupportedWarned = true;
			process.stderr.write(
				"pi-free-bridge relay: two targeted swaps in a row stranded the pool — the targeted swap is off, rotating hard instead\n",
			);
		}
		logWarpEvent("swap_suspended_stranded", { stranded: warpSwapStrandedStreak, usableBefore: before, usable });
	}
	return true;
}

// ---------------------------------------------------------------------------
// Round 1: the free round, and the one terminal attempt (S20, S27, S28)
// ---------------------------------------------------------------------------
//
// An enrollment is the one thing the proxy cannot give back: `POST /swap`
// re-registers a device and `POST /recycle` does it for every exit. Round 1
// therefore spends nothing — it attempts the exits the pool ALREADY has, one
// request each, in the order `chooseWarpExit` ranks them, and every attributable
// 429 parks that egress (S4, S7) before the next candidate is tried. A parked
// egress is skipped, not attempted (S27): the ledger exists to avoid the burnt
// addresses, not to rediscover them.
//
// When nothing clean is left there is still exactly ONE attempt, through the
// last candidate in that same order, because a refusal is never synthesized
// from the ledger alone (S28). It ends the ladder for the request: whatever it
// answers is delivered byte-exact, and nothing retries after that delivery.

/** Pure: every eligible exit, freshest address first — the ranking
 *  `chooseWarpExit` already applies, and the order the whole ladder uses. */
function orderedWarpExits(entries, now) {
	return (Array.isArray(entries) ? entries : [])
		.filter((entry) => isWarpExitChoosable(entry, now))
		.sort((a, b) => b.observed_at - a.observed_at);
}

/** Pure: the candidate the terminal attempt goes through (S28) — the LAST exit of
 *  the ladder's own order, so the final request is spent on the one it would have
 *  tried last anyway. */
function terminalWarpExit(ordered) {
	return ordered[ordered.length - 1];
}

/** Pure: the round-1 candidates. `ordered` is every eligible exit the request has
 *  not attempted yet, freshest address first; `clean` is that list with the parked
 *  egresses removed (S27). The terminal attempt takes the last entry of `ordered`:
 *  the least preferred exit the ladder knows, which is the candidate it would
 *  have tried last anyway. */
function freeRoundOrder(entries, ledger, now = Date.now(), skipId, model) {
	const ordered = orderedWarpExits(entries, now).filter((entry) => entry.id !== skipId);
	return {
		ordered,
		clean: ordered.filter((entry) => !isEgressParked(ledger, entry.ip, now, model)),
	};
}

/** The candidates round 1 may use, or `undefined` when the proxy publishes none:
 *  an older binary has no structured list, so there is nothing to choose from
 *  and today's single attempt stays exactly as it is (S11). */
async function freeRoundCandidates(config, now, skipId, model) {
	if ((await warpExitsCapability(config, now)) !== "structured") return undefined;
	const entries = await readWarpExitsDetail(config, now);
	if (!Array.isArray(entries)) return undefined;
	return freeRoundOrder(entries, quotaLedger, now, skipId, model);
}

/** One round-1 attempt through one named exit. Three answers: the exit answered
 *  (`delivered`), the exit refused with a 429 whose bytes are kept for the
 *  terminal delivery (`refused`), or the attempt produced no response at all
 *  (`undefined`). An id `proxyUrlWithExit` could not spell is not an attempt:
 *  a credential the proxy cannot parse must never reach it (S3). */
async function freeRoundAttempt(config, pathname, body, exit) {
	const proxyUrl = proxyUrlWithExit(config.warpProxy, exit.id);
	if (proxyUrl === config.warpProxy) return undefined;
	warpCrossExitAttempts += 1;
	// S6: attribution needs the counters from BEFORE the attempt, because only
	// the movement of `served` says a tunnel opened.
	const before = await readWarpSnapshot(config);
	let response;
	try {
		response = await egressFetch(config, pathname, { body: JSON.stringify(body), proxyUrl }, "warp");
	} catch (err) {
		const reason = err && err.message ? err.message : String(err);
		process.stderr.write(`pi-free-bridge relay: warp attempt on ${exit.id} produced no response — ${reason}\n`);
		logWarpEvent("free_round_failed", { exit: exit.id, reason });
		return undefined;
	}
	warp429Streak = bumpWarp429Streak(warp429Streak, response.status, "warp");
	// S22: only a SUCCESS is adopted. A 5xx from the next exit is a failed
	// attempt, not an answer: adopting it would replace the 429 already in hand
	// with a burnt exit's error, and the client can act on the refusal only.
	if (response.status < 400) {
		logWarpEvent("free_round_delivered", { exit: exit.id, status: response.status });
		return { delivered: response };
	}
	if (response.status !== 429) {
		await response.arrayBuffer(); // drain for connection reuse
		process.stderr.write(
			`pi-free-bridge relay: warp attempt on ${exit.id} answered ${response.status} — not adopted\n`,
		);
		logWarpEvent("free_round_error", { exit: exit.id, status: response.status });
		return undefined;
	}
	// S4/S7: the attempt carried this exit's credential, so an attributable 429
	// names the address that served it — parked before the next candidate runs.
	parkWarpExitOn429(
		config,
		exit,
		response,
		typeof body?.model === "string" ? body.model : undefined,
	);
	await noteWarpAttribution(config, before);
	logWarpEvent("free_round_refused", { exit: exit.id, ip: quotaEgressKey(exit.ip) });
	// The body is buffered, not drained: this refusal may be the one the client
	// is shown (S28), so its exact bytes and its `retry-after` are kept.
	return {
		refused: {
			status: 429,
			contentType: response.headers.get("content-type"),
			retryAfter: response.headers.get("retry-after"),
			retryAfterMs: parkDurationMs(response.headers.get("retry-after")),
			body: Buffer.from(await response.arrayBuffer()),
		},
	};
}

/** Round 1 in one call. Returns `{ response }` when something answered (that
 *  response is the request's, byte-exact), `{ original }` when every clean
 *  candidate refused (the freshest refusal becomes the fallback the paid round
 *  delivers), or `undefined` when there is no evidence to act on. */
async function freeWarpRound(config, pathname, body, client, attemptedId) {
	const model = typeof body?.model === "string" ? body.model : undefined;
	const candidates = await freeRoundCandidates(config, Date.now(), attemptedId, model);
	if (!candidates || candidates.ordered.length === 0) return undefined;

	if (candidates.clean.length === 0) {
		// S28: every egress the ladder knows is parked, so this is the one final
		// attempt, through the last candidate in the ladder's own order.
		const terminalExit = terminalWarpExit(candidates.ordered);
		const terminal = await freeRoundAttempt(config, pathname, body, terminalExit);
		if (!terminal) return undefined; // no response: the 429 in hand stands
		if (terminal.delivered) return { response: terminal.delivered };
		return { terminal: terminal.refused };
	}

	let last;
	for (const exit of candidates.clean) {
		// A client that left is nobody to answer, and its dead connection is not a
		// reason to spend another exit's quota.
		if (client && client.gone) break;
		const attempt = await freeRoundAttempt(config, pathname, body, exit);
		if (!attempt) continue;
		if (attempt.delivered) return { response: attempt.delivered };
		last = attempt.refused;
	}
	return last ? { original: last } : undefined;
}

/** S8/S14: the bounded ladder, in ascending cost. A targeted swap replaces ONLY
 *  the exit that served the 429 and keeps the pool serving through the other
 *  one: one enrollment instead of N, no stream cut, nothing left empty. One
 *  resend on the fresh exit decides whether that was enough.
 *
 *  The harder rotation runs last and only when the fresh exit refused too,
 *  because it is the only step that tears down our own tunnel and every stream
 *  riding it. Bounded by construction: at most two attempts per request, and the
 *  original 429 is delivered byte-exact when neither works.
 *
 *  An accepted swap is waited out (`waitForPoolReplacement`) so the resend is
 *  served by the exit it enrolled instead of the standby the drained one left
 *  behind. That wait is NOT a settle verdict: it only asks whether the pool
 *  changed, so whether a swap stranded the pool is still judged on the next run
 *  (`judgeStrandedWarpSwap`), by usable-exit count.
 *
 *  No attribution means no target, and a body-less swap picks by live streams —
 *  which, by the time a 429 is being diagnosed, points at the wrong exit. So the
 *  ladder skips straight to the rotation instead of guessing.
 *
 *  `ladder` carries this request's budget (`clock`, S1) and whether the refill
 *  loop is armed (`refill`, S5). Both are decided once, by `forward`, before the
 *  request spends anything: the evidence for the loop has to predate it. */
export async function recoverWarp429(config, pathname, body, original, client, ladder = {}) {
	// S20/S27/S28: round 1 is free and comes first, before anything is spent.
	const free = await freeWarpRound(config, pathname, body, client, original.exitId);
	// Something answered: that response is what the client gets, byte-exact, and
	// nothing runs after it (S22).
	if (free && free.response) return { egress: "warp", response: free.response };
	// Nothing clean was left, so the terminal attempt's own refusal IS the
	// delivery (S28) — never a refusal synthesized from the ledger.
	if (free && free.terminal) {
		logWarpEvent("terminal_429", { status: free.terminal.status });
		return { egress: "warp", response: rebuildOriginal(free.terminal).response };
	}
	// Every clean candidate refused: the paid round still gets its turn, and the
	// 429 it delivers on failure is the FRESHEST refusal, not the first one (S28)
	// — that is the `retry-after` the client can act on.
	if (free && free.original) {
		original = free.original;
		logWarpEvent("free_round_exhausted", { retryAfterMs: original.retryAfterMs });
	}
	// Read the pool once, before the decision: a targeted swap costs the exit that
	// served us, so it is only worth spending while another healthy exit remains
	// to serve the retry. A snapshot that cannot be read counts as no standby.
	const snapshot = await readWarpSnapshot(config);
	// S14: the previous swap's drain gets its verdict here, before this run decides
	// anything of its own. No wait was spent inside the request that asked for it.
	const stranded = judgeStrandedWarpSwap(snapshot);
	const decision = stranded
		? { swap: false, reason: "stranded" }
		: decideWarpSwap({
				exitId: tunnelExit,
				healthy: snapshot ? snapshot.healthy : 0,
				// S13: a parked exit makes the recycle the right tool — the swap
				// replaces one exit and leaves the 30 minute parks alone, while only
				// fresh enrollments clear them.
				parked: hasParkedExit(snapshot),
				retryAfterMs: original.retryAfterMs,
				enabled: WARP_SWAP_ENABLED && warpSwapEnabledOverride,
				inFlight: warpSwapInFlight,
			});
	if (!decision.swap) {
		logWarpEvent("ladder_swap_skipped", { reason: decision.reason, exit: tunnelExit });
		return resendAfterRotation(config, pathname, body, original, client, ladder);
	}
	const drainedExit = tunnelExit;
	const swap = await swapWarpExit(config, drainedExit, client);
	if (swap.swapped) {
		// S14: the swap was accepted, not finished, so the usable exit count is
		// remembered for the NEXT run's verdict (by count, because a re-enrolment
		// publishes a new id and identity proves nothing).
		warpSwapPoolBefore = usableExitCount(snapshot);
		// The resend waits for the pool to actually change: sent on the acceptance
		// alone it leaves while the drained exit is still out and the standby serves
		// it, which is the swap buying nothing (observed live on 2026-11-05). The
		// wait is bounded by the request's clock (or the rotation timeout) and by a
		// client that leaves, so an unconfirmed replacement delivers the original.
		const replaced = await waitForPoolReplacement(config, snapshot, [drainedExit], client, {
			clock: ladder.clock,
		});
		if (!replaced.changed) {
			// The wait ended because the client left or the request budget ran out:
			// no resend is spent, so the original 429 is delivered. The swap finishes
			// in the proxy and the next request finds the fresh exit. This wait says
			// nothing about stranding — see above.
			logWarpEvent("swap_wait_abandoned", { exit: drainedExit, reason: replaced.reason });
			return rebuildOriginal(original);
		}
		logWarpEvent("swap_wait_ok", { exit: drainedExit, newExit: replaced.newExit, usable: replaced.usable });
		const attempt = await resendWarpOnce(config, pathname, body, original, "swap");
		if (attempt && attempt.refused) {
			// S28: the swap's resend refused too, so it is now the newest refusal the
			// ladder holds. A rotation that cannot confirm delivers THIS window.
			original = attempt.refused;
		} else if (attempt) {
			return attempt;
		}
		return resendAfterRotation(config, pathname, body, original, client, ladder);
	}
	return resendAfterRotation(config, pathname, body, original, client, ladder);
}

/** Pure: the upstream headers the relay forwards downstream. `content-type`
 *  keeps the body readable; `retry-after` is what makes a gate 429 actionable,
 *  because it carries the seconds until the quota resets. Without it the client
 *  can only guess, and guessing midnight UTC is exactly the wrong answer for a
 *  user in any other time zone. Everything else stays upstream: it is the
 *  upstream's business, not the client's. */
export function forwardedHeaders(source) {
	const headers = {};
	if (!source || typeof source.get !== "function") return headers;
	const contentType = source.get("content-type");
	if (contentType) headers["content-type"] = contentType;
	const retryAfter = source.get("retry-after");
	if (retryAfter) headers["retry-after"] = retryAfter;
	return headers;
}

/** S13: has this connection lost its client while the response is still unwritten?
 *  Node answers that with the response's `close` (handled in `trackClient`). Bun
 *  never fires it for a client that left: measured on Bun 1.3.12 (2026-11-06,
 *  `.tmp-probe/signals.mjs`), an abandoned request emits nothing at all — no
 *  `res:close`, no `res:finish`, no socket `close`/`end`, and `res.destroyed`,
 *  `res.writableEnded` and `res.socket.destroyed` all stay `false` — while the
 *  connection's remote endpoint, documented `net.Socket` properties, go away:
 *  `remoteAddress`/`remotePort`/`remoteFamily` turn `undefined` about 50 ms after
 *  the client hangs up. In the normal case those properties keep their values for
 *  the whole life of the request, including past `res:finish` and `res:close`, so
 *  they only ever disappear for a client that is no longer there. */
function clientLeft(res) {
	if (res.writableEnded) return false;
	const socket = res.socket;
	if (!socket) return false;
	return socket.remoteAddress === undefined;
}

/** S13: marks a client that went away before the response finished. Two signals
 *  because the runtimes disagree: the response's `close` (also fires after a
 *  normal finish, so the `writableEnded` guard matters) and the connection's
 *  lost remote endpoint, observed when `gone` is read. Both flip forward only;
 *  neither ever resets, so a wait that has been abandoned stays abandoned. */
function trackClient(res) {
	let gone = false;
	res.on("close", () => {
		if (!res.writableEnded) gone = true;
	});
	return {
		get gone() {
			if (!gone && clientLeft(res)) gone = true;
			return gone;
		},
	};
}

/** Stop pulling upstream while the client buffer is full, but never wait for a
 * drain after the response has closed or failed. */
function waitForResponseDrain(res, client) {
	return new Promise((resolve) => {
		const finish = (drained) => {
			res.off("drain", onDrain);
			res.off("close", onStop);
			res.off("error", onStop);
			resolve(drained);
		};
		const onDrain = () => finish(true);
		const onStop = () => finish(false);
		res.once("drain", onDrain);
		res.once("close", onStop);
		res.once("error", onStop);
		if (client.gone || res.destroyed || res.writableEnded) onStop();
	});
}

// Only explicit non-streaming clients use this bounded, request-local SSE fold.
async function aggregateCompletion(response, client, onFirstDelta) {
	const completion = { object: "chat.completion" };
	const choices = new Map();
	const decoder = new TextDecoder();
	let pending = "";
	let data = [];
	let done = false;
	function event() {
		if (!data.length) return;
		const text = data.join("\n");
		data = [];
		if (text === "[DONE]") {
			done = true;
			return;
		}
		let chunk;
		try {
			chunk = JSON.parse(text);
		} catch {
			throw new Error("invalid upstream SSE JSON");
		}
		onFirstDelta?.();
		for (const key of ["id", "model", "created", "usage", "system_fingerprint", "service_tier"]) {
			if (chunk[key] !== undefined) completion[key] = chunk[key];
		}
		for (const part of chunk.choices ?? []) {
			let choice = choices.get(part.index);
			if (!choice) {
				choice = { index: part.index, message: { role: "assistant", content: null }, finish_reason: null, tools: new Map() };
				choices.set(part.index, choice);
			}
			const delta = part.delta ?? {};
			if (delta.role !== undefined) choice.message.role = delta.role;
			if (delta.content != null) choice.message.content = (choice.message.content ?? "") + delta.content;
			if (part.finish_reason != null) choice.finish_reason = part.finish_reason;
			for (const fragment of delta.tool_calls ?? []) {
				let tool = choice.tools.get(fragment.index);
				if (!tool) {
					tool = { id: "", type: "function", function: { name: "", arguments: "" } };
					choice.tools.set(fragment.index, tool);
				}
				if (fragment.id) tool.id += fragment.id;
				if (fragment.type) tool.type = fragment.type;
				if (fragment.function?.name) tool.function.name += fragment.function.name;
				if (fragment.function?.arguments) tool.function.arguments += fragment.function.arguments;
			}
		}
	}
	function consume(text) {
		pending += text;
		let newline;
		while (!done && (newline = pending.indexOf("\n")) !== -1) {
			const line = pending.slice(0, newline).replace(/\r$/, "");
			pending = pending.slice(newline + 1);
			if (!line) event();
			else if (line === "data" || line.startsWith("data:")) {
				data.push(line === "data" ? "" : line.slice(5).replace(/^ /, ""));
			}
		}
	}
	if (!response.body) {
		throw Object.assign(new Error("upstream SSE ended without [DONE]"), { failureCode: "empty_response" });
	}
	const reader = response.body.getReader();
	let bytes = 0;
	let cancellation;
	const cancel = () => {
		// One cancellation for DONE, rejection or departure, even if a read is pending.
		cancellation ??= Promise.resolve().then(() => reader.cancel()).catch(() => {});
		return cancellation;
	};
	// Bun may expose departure only through the socket endpoint disappearing.
	const departure = setInterval(() => {
		if (client.gone) void cancel();
	}, 25);
	try {
		while (!done) {
			if (client.gone) return;
			const next = await reader.read();
			if (client.gone) return;
			if (next.done) {
				consume(decoder.decode() + "\n\n");
				break;
			}
			bytes += next.value.byteLength;
			if (bytes > 32 * 1024 * 1024) throw new Error("upstream SSE exceeds 32 MiB");
			consume(decoder.decode(next.value, { stream: true }));
		}
		if (!done) {
			throw Object.assign(new Error("upstream SSE ended without [DONE]"), {
				failureCode: bytes === 0 ? "empty_response" : "stream_cut",
			});
		}
	} finally {
		clearInterval(departure);
		await cancel();
		reader.releaseLock();
	}
	completion.choices = [...choices.values()].sort((a, b) => a.index - b.index).map(({ tools, ...choice }) => {
		if (tools.size) choice.message.tool_calls = [...tools].sort(([a], [b]) => a - b).map(([, tool]) => tool);
		return choice;
	});
	return completion;
}

// Exported for the request-path tests: the counter and the drain order are only
// observable from a real `forward()` call.
export async function forward(req, res, pathname, config, existingTrace) {
	const trace = existingTrace ?? createRequestTrace(req, res, pathname, {
		onEnd: (record) => {
			lastRequestTrace = record;
		},
	});
	// S1 (ladder-refill): one budget per request, measured from the monotonic
	// origin `received` was stamped at. It is built here, once, and threaded into
	// the ladder, so "how long has this request been running" has a single answer.
	const ladderClock = createLadderClock({
		monotonicNow: typeof trace.monotonicNow === "function" ? trace.monotonicNow : undefined,
		startedAt: trace.startedMono,
		...(ladderBudgetForTests ?? {}),
	});
	// S5 (ladder-refill): whether the refill loop is available is decided HERE,
	// before this request spends anything, so a park the request creates itself is
	// never the evidence it acts on (L1: "solo si estan parquedas de antemano").
	const ladder = { clock: ladderClock, refill: hasLiveQuotaPark(quotaLedger) };
	const client = trackClient(res);
	let countedDelivering = false;
	try {
		const raw = await readBody(req);
		trace.step("body_received");
		const incoming = JSON.parse(raw);
		const source = incoming && typeof incoming === "object" ? incoming : {};

		// The only mutations on the Pi path: the gate-mandated `<env>` block, the
		// tool names, `stream: true` (S21-S23), and fail-open tool-output compaction (S5).
		const tokenSaverEnabled = config.tokenSaver !== false && process.env.RELAY_TOKEN_SAVER !== "0";
		const compacted = compressToolOutputs(
			{ ...source, messages: ensureEnvBlock(source.messages, config.cwd) },
			tokenSaverEnabled,
		);
		if (compacted.stats.hits.length > 0) {
			tokenSaverStats.blocksCompacted += compacted.stats.hits.length;
			tokenSaverStats.bytesBefore += compacted.stats.bytesBefore;
			tokenSaverStats.bytesAfter += compacted.stats.bytesAfter;
			tokenSaverStats.bytesSaved += compacted.stats.saved;
			logWarpEvent("token_saver", {
				hits: compacted.stats.hits.length,
				saved: compacted.stats.saved,
				filters: [...new Set(compacted.stats.hits.map((h) => h.filter))],
			});
		}
		const body = ensureGateTools({
			...compacted.body,
			stream: true,
		});

		// relay-mime-allowlist S1: an image the target model does not declare is
		// refused HERE, before anything leaves. The vendor's own answer for it
		// arrives in-band on a 200, which hands the client a successful empty
		// answer it cannot diagnose (L2/L3), so the refusal has to be ours.
		const refusedImage = await refuseUndeclaredImage(body, config);
		if (refusedImage) {
			trace.step("image_mime_refused");
			sendJson(res, refusedImage.status, refusedImage.payload);
			return;
		}

		// S5: walk the egress chain, failover only while nothing has reached
		// the client. Whatever response ends the loop is delivered verbatim by
		// the code below (error body byte-exact included).
		const order = egressOrder(config.warpMode, warpPreferred, Date.now() < localParkedUntil);
		const errors = [];
		let response = undefined;
		let last429 = undefined;
		let sawWarp429 = false;
		// Request-local: a long rotation waits next to other requests, so the
		// egress that answered THIS request cannot live in a module global that
		// another handler overwrites in the meantime.
		let egressUsed = undefined;
		// The exit the delivered 429 was served by, so round 1 never asks the same
		// exit twice for one request (S20, S24).
		let ladderExitId;
		trace.step("dispatch");
		for (const egress of order) {
			egressUsed = egress;
			let candidate;
			// S2/S3: the exit THIS attempt prefers and the proxy URL that names it.
			// Both stay unset unless a credential actually went out, so an attempt with
			// no preference is byte-identical to the one before this feature.
			let attemptExit;
			let attemptProxy;
			try {
				// S6: attribution needs the counters from BEFORE this attempt, because
				// `served` is monotonic and only its movement says a tunnel opened.
				const warpBefore = egress === "warp" ? await readWarpSnapshot(config) : undefined;
				if (egress === "warp") {
					const chosen = await preferredExitForAttempt(
						config,
						Date.now(),
						typeof body?.model === "string" ? body.model : undefined,
					);
					const withExit = chosen ? proxyUrlWithExit(config.warpProxy, chosen.id) : undefined;
					// `proxyUrlWithExit` hands the original URL back for an id it cannot spell
					// as a credential, and an unchanged URL means nothing was preferred.
					if (chosen && withExit !== config.warpProxy) {
						attemptExit = chosen;
						attemptProxy = withExit;
						ladderExitId = chosen.id;
						preferredExitId = chosen.id;
						logWarpEvent("warp_exit_preferred", { exit: chosen.id, ip: quotaEgressKey(chosen.ip) });
					}
				}
				candidate = await egressFetch(
					config,
					pathname,
					{ body: JSON.stringify(body), proxyUrl: attemptProxy },
					egress,
				);
				// relay-warp-auto-recycle: count OBSERVED warp responses, not only
				// the delivered one — a warp 429 that falls back to a local
				// success must still extend the streak.
				if (egress === "warp") {
					warp429Streak = bumpWarp429Streak(warp429Streak, candidate.status, "warp");
					if (candidate.status === 429) {
						logWarpEvent("warp_429", { streak: warp429Streak, delivering: deliveringWarpStreams });
						// S4: an attempt that named an exit makes this 429 attributable to an
						// egress address, so the park can be remembered by IP.
						parkWarpExitOn429(
							config,
							attemptExit,
							candidate,
							typeof body?.model === "string" ? body.model : undefined,
						);
						await noteWarpAttribution(config, warpBefore);
					}
					// S10: the trigger is the whole request, not the last egress — in
					// either `auto` order, a 429 observed through warp is exit evidence
					// even when a local fallback delivered something else. Mode `off`
					// never reaches warp at all, so it keeps today's behavior by
					// construction (S9).
					if (candidate.status === 429) sawWarp429 = true;
				}
				// S16: a local 429 is the local IP's own quota, and its `retry-after`
				// is the only honest source for when that ends. Park it, so the next
				// turns do not spend themselves on an IP the gate already refused.
				if (egress === "local" && candidate.status === 429) {
					const parked = parkDurationMs(candidate.headers.get("retry-after"));
					if (parked) {
						const now = Date.now();
						localParkedUntil = now + parked;
						// S10: the same park goes to the ledger file, so a restart does not offer
						// the burnt IP first again. The write is best-effort and never throws.
						rememberQuotaPark({
							ip: LOCAL_EGRESS_KEY,
							parkedUntil: localParkedUntil,
							reason: "gate_429",
							now,
						});
						// The park is only stale once the public address moves: record it,
						// best-effort, so a later re-check has something to compare.
						void recordLocalParkIp(now).catch(() => {});
						process.stderr.write(
							`pi-free-bridge relay: local egress parked for ${Math.round(parked / 1000)}s after its own 429\n`,
						);
						logWarpEvent("local_parked", { parkedMs: parked });
					}
				}
			} catch (err) {
				const errVerdict = classifyThrownError(err, client.gone);
				lastFailure = errVerdict;
				// S7/S1: modo "on" y WARP falla con error retryable de red/timeout
				// (no un request abortado ni una negativa de contrato) -> fallback a local.
				if (config.warpMode === "on" && egress === "warp" && (errVerdict.retryable || isNetworkError(err)) && errVerdict.kind !== "aborted") {
					try {
						candidate = await egressFetch(config, pathname, {
							body: JSON.stringify(body),
						}, "local");
						egressUsed = "local";
						response = candidate;
						break;
					} catch (err2) {
						lastFailure = classifyThrownError(err2, client.gone);
						errors.push(`local: ${err2 && err2.message ? err2.message : String(err2)}`);
						continue;
					}
				}
				errors.push(`${egress}: ${err && err.message ? err.message : String(err)}`);
				continue;
			}
			if (candidate.status === 429) {
				// The raw gate 429 is payday evidence for the client; the old
				// relay piped it through byte-exact when there was no alternate
				// egress. Keep it instead of the drain, and only fall back while
				// another egress in the chain actually exists.
				if (egress === order[order.length - 1]) {
					response = candidate;
					break;
				}
				await candidate.arrayBuffer(); // drain for connection reuse
				last429 = `429 (${egress})`;
				errors.push(`${egress}: 429`);
				continue;
			}
			response = candidate;
			break;
		}
		// S5/S7/S8: nothing has been written downstream, so a confirmed rotation
		// can buy exactly one resend. The original is buffered BEFORE the wait: a
		// rotation takes seconds, nothing may reach the client meanwhile, and if
		// the resend is refused those exact bytes are what gets delivered.
		if (response && response.status === 429 && sawWarp429 && WARP_RESEND_ENABLED && !client.gone) {
			const resend = await recoverWarp429(
				config,
				pathname,
				body,
				{
					status: response.status,
					contentType: response.headers.get("content-type"),
					retryAfter: response.headers.get("retry-after"),
					// S20/S24: the exit that already had its attempt on this request, so
					// round 1 spends the other ones instead of repeating this one.
					exitId: ladderExitId,
					body: Buffer.from(await response.arrayBuffer()),
					// Read here, while the header still exists: the decision to spend an
					// enrollment instead of waiting depends on how long the wait is.
					retryAfterMs: parkDurationMs(response.headers.get("retry-after")),
				},
				client,
				ladder,
			);
			response = resend.response;
			// No egress means the original 429 was handed back, so it keeps the
			// egress that produced it.
			if (resend.egress) egressUsed = resend.egress;
		}
		// S23: one terminal 429 per request, counted on the response the CLIENT
		// actually gets, so a request that ends in a refusal is visible here whether
		// it went through the ladder, fell back to the original, or never ran the
		// ladder at all (a legacy proxy, or the resend switched off).
		if (response && response.status === 429) warpTerminal429s += 1;

		// Count this response for as long as it is being delivered over warp. A
		// rotation would kill it, and it already passed the gate, so it is exactly
		// what the drain wait protects. Counted BEFORE the rotation below, so that no
		// await added between here and there can leave a fresh delivery invisible.
		// Errors are not counted: they are short and not worth making a wait for.
		if (response && egressUsed === "warp" && response.status < 400) {
			deliveringWarpStreams += 1;
			countedDelivering = true;
		}

		// relay-warp-auto-recycle: evaluate after the whole chain, and whatever
		// we deliver — a fully rate-limited chain (502 below) still rotates the
		// burnt exit before the client retries.
		await maybeRecycleWarp(config, typeof body?.model === "string" ? body.model : undefined);
		if (!response && last429) {
			// Non-last 429 with every fallback exhausted: surface the chain.
			sendJson(res, 502, { error: { message: `rate limited on every egress: ${errors.join("; ")}` } });
			return;
		}
		if (!response) {
			const message =
				errors.length > 0
					? `all egress attempts failed: ${errors.join("; ")}`
					: "no egress configured";
			sendJson(res, 502, { error: { message } });
			return;
		}
		warpPreferred = updateWarpPreference(config.warpMode, egressUsed, response.status);
		// The module global is written once per finished request, from this
		// request's own value: `/health` reports the last egress of the last
		// completed request, and a concurrent one cannot leak into it.
		lastEgress = egressUsed;
		logWarpEvent("deliver", { status: response.status, egress: egressUsed });

		// S20: status and content-type pass through, the body is piped unparsed.
		// S15: `retry-after` rides along, so a 429 arrives with its own reset
		// window instead of forcing the client to guess.
		const headers = forwardedHeaders(response.headers);

		// Error diagnostics (bun-upgrades S3): a gate rejection carries the
		// usable evidence in its JSON body. Snapshot it (bounded) before piping,
		// and hand the exact same bytes back — never rewrite or terminate them,
		// so Content-Length and SSE framing stay untouched.
		if (response.status >= 400) {
			const errorBody = Buffer.from(await response.arrayBuffer());
			const snapshot = errorBody.subarray(0, 4096);
			const snapshotText = snapshot.toString("utf8");
			const fields = extractFailureFields(snapshotText);
			const verdict = classifyFailure({
				status: response.status,
				code: fields.code,
				message: fields.message,
				body: snapshotText,
				retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
			});
			lastFailure = verdict;
			logWarpEvent("upstream_failure", {
				status: response.status,
				egress: egressUsed,
				kind: verdict.kind,
				scope: verdict.scope,
				retryable: verdict.retryable,
				rule: verdict.rule,
			});
			process.stderr.write(
				`pi-free-bridge relay: upstream ${response.status} [${verdict.kind}/${verdict.scope}] via ${egressUsed} ${toUpstreamUrl(config.upstream, pathname)}\n` +
					`pi-free-bridge relay: session ${config.session} (from ${config.sessionSource})\n` +
					`pi-free-bridge relay: upstream body: ${snapshotText}\n`,
			);
			res.writeHead(response.status, headers);
			res.end(errorBody);
			return;
		}

		if (source.stream === false && response.status >= 200 && response.status < 300 &&
			headers["content-type"]?.split(";")[0].trim().toLowerCase() === "text/event-stream") {
			const completion = await aggregateCompletion(response, client, () => trace.markFirstDelta());
			if (client.gone) {
				trace.end("aborted");
				return;
			}
			sendJson(res, response.status, completion, { ...headers, "x-egress-used": egressUsed });
			return;
		}

		res.writeHead(response.status, { ...headers, "x-egress-used": egressUsed });

		if (!response.body) {
			res.end();
			return;
		}

		const reader = response.body.getReader();
		let checkedFirstDelta = false;
		const deltaDecoder = new TextDecoder();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (client.gone) {
				// Nobody is listening: stop draining the upstream into a dead socket.
				await reader.cancel();
				trace.end("aborted");
				return;
			}
			const buf = Buffer.from(value);
			if (!checkedFirstDelta) {
				const text = deltaDecoder.decode(buf, { stream: true });
				if (hasUpstreamDelta(text)) {
					checkedFirstDelta = true;
					trace.markFirstDelta();
				}
			}
			if (!res.write(buf)) {
				const drained = await waitForResponseDrain(res, client);
				if (!drained || client.gone) {
					await reader.cancel();
					trace.end("aborted");
					return;
				}
			}
		}
		res.end();
	} catch (err) {
		// Only our body-limit error changes status; other failures remain 502.
		const status = err instanceof RequestBodyTooLargeError ? 413 : 502;
		if (!(err instanceof RequestBodyTooLargeError)) {
			lastFailure = classifyThrownError(err, client.gone);
			logWarpEvent("upstream_failure", {
				status,
				kind: lastFailure.kind,
				scope: lastFailure.scope,
				retryable: lastFailure.retryable,
				rule: lastFailure.rule,
			});
		}
		sendJson(res, status, { error: { message: err && err.message ? err.message : String(err) } });
	} finally {
		if (countedDelivering) deliveringWarpStreams -= 1;
	}
}

/** Upstream prices are nested (`cost.text.<kind>.price`), unlike the flat shape
 *  the old OpenCode cache file used. Reading only flat numbers classifies every
 *  vendor model as paid, which would mean zero free models out of 86. */
export function catalogPrice(meta, kind) {
	const cost = (meta && meta.cost) || {};
	const text = cost.text || {};
	const node = text[kind];
	if (node && typeof node.price === "number") return node.price;
	if (typeof cost[kind] === "number") return cost[kind];
	return undefined;
}

/** The free tier of an upstream `/models` payload, flattened to the shape the
 *  extension publishes.
 *
 *  A model whose price cannot be read is SKIPPED, never assumed free: an
 *  unreadable price is not a zero price, and guessing would advertise as free
 *  something that can spend the user's quota. Exported for tests. */
export function freeCatalog(payload) {
	const listed = (payload && (payload.data ?? payload.models)) || [];
	const models = [];
	const skipped = [];
	for (const entry of listed) {
		if (!entry || typeof entry !== "object") continue;
		const id = entry.id;
		if (typeof id !== "string" || id.length === 0) continue;

		const input = catalogPrice(entry, "input");
		const output = catalogPrice(entry, "output");
		if (input === undefined || output === undefined || input !== 0 || output !== 0) {
			skipped.push(id);
			continue;
		}

		const limit = entry.limit || {};
		const modalities = entry.modalities || {};
		const capabilities = entry.capabilities || {};
		models.push({
			id,
			name: typeof entry.name === "string" && entry.name ? entry.name : id,
			family: entry.family,
			reasoning: Boolean(capabilities.reasoning && capabilities.reasoning.supported),
			limit: { context: limit.context, output: limit.output },
			input: modalities.input || ["text"],
		});
	}
	models.sort((a, b) => a.id.localeCompare(b.id));
	return { models, skipped };
}

/** Ask the vendor for its catalog and answer with the free tier — or with a
 *  READABLE failure. An unreachable vendor, a 429 or a dead tunnel must never
 *  look like "this service has no free models": those are different facts and
 *  the extension renders them differently.
 *
 *  `signal` is optional and belongs to the caller: the MIME guard passes its own
 *  so a read that outlived its deadline can be cancelled (S4), while the
 *  `/models` routes pass none and keep exactly the request they always sent.
 *
 *  Every failure here is a `return`, not a throw — an aborted fetch lands in the
 *  same `catch` below and becomes `{ ok: false }` like any other unreachable
 *  catalog. That is why cancelling this read can never introduce a new branch
 *  in the fail-open path (S3). */
export async function relayCatalog(config, signal = undefined) {
	const url = toUpstreamUrl(config.upstream, "/models");
	try {
		const response = await fetch(url, {
			method: "GET",
			headers: egressHeaders(config),
			// Only a caller that asked for cancellation sends a signal; the routes
			// that did not keep today's init object exactly.
			...(signal === undefined ? {} : { signal }),
		});
		if (!response.ok) {
			return {
				ok: false,
				service: SERVICE,
				source: url,
				status: response.status,
				reason: `${url} -> HTTP ${response.status}`,
			};
		}
		const { models, skipped } = freeCatalog(await response.json());
		return { ok: true, service: SERVICE, source: url, models, skipped: skipped.length };
	} catch (err) {
		return {
			ok: false,
			service: SERVICE,
			source: url,
			reason: `${url} unreachable: ${err && err.message ? err.message : String(err)}`,
		};
	}
}

/** Where the console lives. Local, so the panel stays an optional companion. */
const PANEL_ROOT = "/panel";

let panelModule;
/** Load the console once. A missing module leaves the relay exactly as it was:
 *  the panel is an interface, never a dependency of serving traffic. */
async function loadPanel() {
	if (panelModule !== undefined) return panelModule;
	for (const spec of ["./core/panel.mjs", "./panel.mjs"]) {
		try {
			panelModule = await import(new URL(spec, import.meta.url));
			return panelModule;
		} catch {
			/* the next location may hold it */
		}
	}
	panelModule = null;
	return null;
}

/** Publish the console on its own door when `RELAY_PANEL_PORT` is set, so a host
 *  outside this machine can see the panel while `/v1` stays private. The listener
 *  answers nothing but the panel: exposing it never exposes the bridge's traffic,
 *  and without the variable the relay behaves exactly as before. */
async function startPanelDoor(port, config) {
	const panel = await loadPanel();
	if (!panel) return;
	// A published container port lands on the container's own interface, so the
	// bind address is a decision the caller makes, and loopback stays the default.
	const host = process.env.RELAY_PANEL_HOST || "127.0.0.1";
	const door = createServer((req, res) => {
		void (async () => {
			const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
			if (pathname === PANEL_ROOT || pathname.startsWith(`${PANEL_ROOT}/`)) {
				const body = req.method === "POST" ? await readPanelJson(req) : undefined;
				const answer = await panel.handlePanel({ method: req.method, pathname, body }, panelDeps(config));
				if (answer) {
					res.writeHead(answer.status, answer.headers);
					res.end(answer.body);
					return;
				}
			}
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
			res.end("not found\n");
		})().catch((err) => {
			sendJson(res, 500, { error: { message: err && err.message ? err.message : String(err) } });
		});
	});
	door.on("error", (err) => {
		process.stderr.write(`pi-free-bridge panel: ${err && err.message ? err.message : String(err)}\n`);
	});
	door.listen(port, host, () => {
		// Never stdout: the extension reads that line for the relay's own address.
		process.stderr.write(`pi-free-bridge panel listening on http://${host}:${port}${PANEL_ROOT}\n`);
	});
	return door;
}

async function readPanelJson(req) {
	try {
		const raw = String((await readBody(req)) ?? "").trim();
		return raw ? JSON.parse(raw) : {};
	} catch {
		return {};
	}
}

/** The model-scoped parks in one ledger entry that are still live, sorted by the
 *  longest window first (S3 of panel-vivo). Pure: the ledger entry is read,
 *  never rewritten. */
function panelModelParks(entry, now) {
	const byModel =
		entry && entry.parked_by_model && typeof entry.parked_by_model === "object" ? entry.parked_by_model : {};
	const parks = [];
	for (const [model, until] of Object.entries(byModel)) {
		if (typeof until !== "number" || !Number.isFinite(until) || until <= now) continue;
		parks.push({ model, untilMs: until, remainingMs: Math.max(0, until - now) });
	}
	parks.sort((a, b) => b.remainingMs - a.remainingMs);
	return parks;
}

/** One egress's live park: the global deadline and any model-scoped parks, with
 *  the remaining window a human reads. Never invents a deadline. */
function panelParkDetails(entry, now) {
	const models = panelModelParks(entry, now);
	const globalUntil =
		entry && typeof entry.parked_until === "number" && Number.isFinite(entry.parked_until) && entry.parked_until > now
			? entry.parked_until
			: 0;
	let until = globalUntil;
	for (const park of models) if (park.untilMs > until) until = park.untilMs;
	return {
		globalUntil,
		parkedUntil: until > 0 ? until : 0,
		parkedForMs: until > now ? until - now : 0,
		models,
	};
}

function panelParkInfoForIp(ip, ledger, now) {
	const key = ledgerKeyFor(ip);
	const entry = key && ledger && ledger.egresses ? ledger.egresses[key] : undefined;
	return { entry, ...panelParkDetails(entry, now) };
}

/** The ledger file the panel reads: an explicit config path, then the operator's
 *  own override, then the path the relay's startup already resolved. */
function panelQuotaLedgerPath(config) {
	const configured = typeof config?.quotaLedgerPath === "string" ? config.quotaLedgerPath.trim() : "";
	if (configured) return configured;
	const envPath = String(process.env.RELAY_QUOTA_PATH ?? "").trim();
	if (envPath) return envPath;
	if (quotaLedgerFile) return quotaLedgerFile;
	return quotaLedgerPath();
}

/** Everything the console shows, read from the relay's own live state. */
export function panelDeps(config) {
	return {
		loadState: async () => {
			const now = Date.now();
			const parkedForMs = Math.max(0, localParkedUntil - now);
			const mode = normalizeWarpMode(config.warpMode) ?? "off";
			const exitMode = normalizeWarpExitMode(config.warpExitMode) ?? DEFAULT_WARP_EXIT_MODE;
			// Read-only: the ledger is a cache the relay writes on its own path, and
			// the console only observes it (no pruning, no rewrite, no mutation).
			const poolFromFile = readWarpPoolSize(config.warpPoolConfigPath) ?? null;
			const probeWarpProxy = mode !== "off";
			const proxyPoolSize = probeWarpProxy ? (await readWarpProxyPoolSize(config)) ?? null : null;
			// The running proxy is the truth about how many exits it is using: a
			// config file can lag behind a live resize or be overridden by the
			// membership store. Fall back to the file only when the proxy is silent.
			const poolSize = (probeWarpProxy ? proxyPoolSize : null) ?? poolFromFile;
			const poolSizeSource = probeWarpProxy && proxyPoolSize !== null ? "proxy" : poolFromFile !== null ? "config" : null;
			const ledger = readQuotaLedger(panelQuotaLedgerPath(config));
			const ledgerEgresses =
				ledger && ledger.egresses && typeof ledger.egresses === "object" ? ledger.egresses : {};
			let detailEntries = [];
			if (probeWarpProxy) {
				try {
					const detail = await readWarpExitsDetail(config, now);
					detailEntries = Array.isArray(detail) ? detail : [];
				} catch {
					detailEntries = [];
				}
			}
			// The real eligibility: the same state/freshness gate and the same park
			// rule the relay uses when it picks an exit, never a field the proxy omits.
			const exits = detailEntries.map((entry) => {
				const park = panelParkInfoForIp(entry?.ip, ledger, now);
				const usable =
					isWarpExitChoosable(entry, now) && cleanWarpExits([entry], ledger, now).length > 0;
				return {
					id: entry?.id,
					state: entry?.state ?? null,
					ip: entry?.ip ?? null,
					usable,
					parkedForMs: park.parkedForMs,
					parkedByModel: park.models,
				};
			});
			const exitsUsable = exits.filter((entry) => entry.usable).length;
			const parked = [];
			for (const [egress, entry] of Object.entries(ledgerEgresses)) {
				if (!entry || typeof entry !== "object") continue;
				const details = panelParkDetails(entry, now);
				if (details.parkedForMs <= 0) continue;
				parked.push({
					egress,
					exitId: entry.exit_id ?? null,
					reason: entry.reason ?? null,
					hits: Number.isInteger(entry.hits) && entry.hits > 0 ? entry.hits : 1,
					parkedUntil: details.parkedUntil,
					remainingMs: details.parkedForMs,
					models: details.models,
				});
			}
			parked.sort((a, b) => b.remainingMs - a.remainingMs);
			const localDetails = panelParkDetails(ledgerEgresses[LOCAL_EGRESS_KEY], now);
			const localParkedForMs = Math.max(parkedForMs, localDetails.parkedForMs);
			const localEgress = {
				key: LOCAL_EGRESS_KEY,
				parkedForMs: localParkedForMs,
				parkedByModel: localDetails.models,
				ip: localIpObserved?.ip ?? null,
				ipCheckedAt: localIpObserved?.at ?? null,
			};
			// The exit the next attempt would prefer, computed with the relay's own
			// pure selector (never advancing the parallel turn). When every candidate
			// is parked the terminal attempt still names the last ordered candidate,
			// which is the one the panel must flag as parked.
			let chosenExit;
			if (mode !== "off" && detailEntries.length > 0) {
				chosenExit = preferredWarpExit(detailEntries, ledger, now, exitMode, warpExitLastId);
				if (!chosenExit) {
					const ordered = orderedWarpExits(detailEntries, now);
					chosenExit = ordered.length > 0 ? ordered[ordered.length - 1] : undefined;
				}
			}
			let egressNow;
			if (chosenExit) {
				const park = panelParkInfoForIp(chosenExit.ip, ledger, now);
				egressNow = {
					kind: "warp",
					exitId: chosenExit.id,
					ip: chosenExit.ip ?? null,
					parked: park.parkedForMs > 0,
					parkedForMs: park.parkedForMs,
				};
			} else {
				egressNow = {
					kind: "local",
					ip: localIpObserved?.ip ?? null,
					ipCheckedAt: localIpObserved?.at ?? null,
					parked: localParkedForMs > 0,
					parkedForMs: localParkedForMs,
				};
			}
			const wireMode =
				normalizeWireMode(config.wireMode) ??
				resolveWireModeHot(
					process.env.RELAY_WIRE_MODE,
					config.wireConfigPath ? readFileWireMode(config.wireConfigPath) : undefined,
				);
			let models = [];
			let catalogOk = false;
			try {
				const catalog = await relayCatalog(config);
				catalogOk = catalog?.ok === true;
				const list = catalog?.models ?? catalog?.data ?? [];
				models = Array.isArray(list)
					? list.map((entry) => ({
							id: entry?.id ?? entry?.name ?? "?",
							hosts: Array.isArray(entry?.hosts) ? entry.hosts.join(" · ") : (entry?.owned_by ?? "—"),
							status: catalogOk ? "en catálogo" : "sin respuesta",
							tone: catalogOk ? "" : "b",
						}))
					: [];
			} catch {
				models = [];
			}
			let warpPort;
			try {
				warpPort = new URL(config.warpProxy).port || undefined;
			} catch {
				warpPort = undefined;
			}
			return {
				relay: {
					ok: true,
					port: config.port ?? (Number(process.env.PI_FREE_BRIDGE_RELAY_PORT) || DEFAULT_PORT),
					version: RELAY_VERSION,
					gate429: classifyGate429({
						sessionSource: config.sessionSource,
						warp429Streak,
						parkedSeconds: Math.ceil(parkedForMs / 1000),
					}),
					localParkedForMs: parkedForMs,
				},
				warp: {
					port: warpPort,
					mode,
					modeSource: config.warpModeSource,
					// What the relay actually routes with, published as a string so the
					// console can show the current choice instead of a blank row. Same
					// expression as `/health`, so the two surfaces cannot disagree.
					warpExitMode: exitMode,
					exitsUsable,
					recycles: warpRecycles,
					crossExitAttempts: warpCrossExitAttempts,
					terminal429s: warpTerminal429s,
				},
				// T1 (panel-vivo S3-S4): the pool as the relay judges it, the ledger's
				// live parks, the current egress and the effective mode triple.
				exits,
				parked,
				egress: { local: localEgress, now: egressNow },
				settings: {
					warpMode: mode,
					warpExitMode: exitMode,
					warpPool: normalizeWarpPool(config.warpPool),
					warpMaxExits: normalizeWarpMaxExits(config.warpMaxExits) ?? null,
					warpPoolSize: poolSize,
					warpPoolSizeSource: poolSizeSource,
					wireMode,
				},
				// The default-on watchdog: the setting the console edits plus the live state
				// of the last tick (per-exit probe status, counters, errors).
				watchdog: {
					...normalizeWatchdog(config.watchdog),
					running: watchdogState.running,
					lastTickAt: watchdogState.lastTickAt ?? null,
					lastTickDurationMs: watchdogState.lastTickDurationMs ?? null,
					probes: watchdogState.probes,
					parks: watchdogState.parks,
					lastError: watchdogState.lastError ?? null,
					lastHotExit: watchdogState.lastHotExit ?? null,
					exits: watchdogState.exits,
				},
				models,
				activity: [
					`relay listening 127.0.0.1:${config.port ?? (Number(process.env.PI_FREE_BRIDGE_RELAY_PORT) || DEFAULT_PORT)} · v${RELAY_VERSION}`,
					`warp ${mode} · origen ${config.warpModeSource ?? "config"} · ${exitsUsable} exit(s) usable(s)`,
					parkedForMs > 0
						? `egress local parkeado ${Math.ceil(parkedForMs / 1000)} s`
						: "egress local disponible",
					`reciclados ${warpRecycles} · cross-exit ${warpCrossExitAttempts} · 429 terminales ${warpTerminal429s}`,
				],
			};
		},
		setMode: async (mode) => {
			// A RELAY_WARP_MODE pin is absolute by design, so the panel refuses
			// instead of writing a file the relay would ignore.
			if (config.warpModeSource === "env") {
				return {
					ok: false,
					title: "El modo está fijado por el entorno",
					lines: ["RELAY_WARP_MODE manda sobre el archivo: cambialo en el host, no acá."],
				};
			}
			if (!config.warpConfigPath) {
				return {
					ok: false,
					title: "No hay configuración que escribir",
					lines: ["El relay no recibió RELAY_CONFIG_PATH."],
				};
			}
			try {
				const raw = readFileSync(config.warpConfigPath, "utf8");
				const parsed = JSON.parse(raw.startsWith("\ufeff") ? raw.slice(1) : raw);
				const next = { ...(parsed && typeof parsed === "object" ? parsed : {}), warpEnabled: mode };
				const temp = `${config.warpConfigPath}.panel-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
				writeFileSync(temp, JSON.stringify(next, null, 2));
				renameSync(temp, config.warpConfigPath);
				refreshWarpMode(config);
				return { ok: true, title: `Modo ${mode} escrito`, lines: ["El relay lo toma en la próxima petición."] };
			} catch (error) {
				return { ok: false, title: "No se pudo escribir el modo", lines: [String(error?.message ?? error)] };
			}
		},
		setExitMode: async (mode) => {
			// The console normalizes before it calls, so a refusal here means a caller
			// this relay does not know: write nothing.
			const chosen = normalizeWarpExitMode(mode);
			if (!chosen) {
				return {
					ok: false,
					title: "Reparto de salidas inválido",
					lines: [
						`«${mode}» no es un modo de salida. Los válidos son ${WARP_EXIT_MODES.join(", ")}. Nada cambió.`,
					],
				};
			}
			if (!config.warpConfigPath) {
				return {
					ok: false,
					title: "No hay configuración que escribir",
					lines: ["El relay no recibió RELAY_CONFIG_PATH."],
				};
			}
			// One writer for every key: use writeBridgeConfig when writing the same
			// file the relay's config pointer names, so warpExitMode can never clobber
			// another surface's fields (R1-001 / R3-003 / R4-001). When the console
			// targets a different file than the relay's canonical config, fall back to
			// the direct write below so callers are never surprised by a silent no-op.
			if (config.warpConfigPath === BRIDGE_CONFIG_PATH()) {
				const written = writeBridgeConfig({ warpExitMode: chosen });
				if (written) {
					refreshWarpExitMode(config);
					return {
						ok: true,
						title: `Reparto ${chosen} escrito`,
						lines: ["El relay lo toma en la próxima petición."],
					};
				}
				return {
					ok: false,
					title: "No se pudo escribir el reparto",
					lines: ["writeBridgeConfig refused to write the config file."],
				};
			}
			try {
				const raw = readFileSync(config.warpConfigPath, "utf8");
				const parsed = JSON.parse(raw.startsWith("\ufeff") ? raw.slice(1) : raw);
				const next = {
					...(parsed && typeof parsed === "object" ? parsed : {}),
					warpExitMode: chosen,
				};
				const temp = `${config.warpConfigPath}.panel-${process.pid}`;
				writeFileSync(temp, JSON.stringify(next, null, 2));
				renameSync(temp, config.warpConfigPath);
				refreshWarpExitMode(config);
				return {
					ok: true,
					title: `Reparto ${chosen} escrito`,
					lines: ["El relay lo toma en la próxima petición."],
				};
			} catch (error) {
				return {
					ok: false,
					title: "No se pudo escribir el reparto",
					lines: [String(error?.message ?? error)],
				};
			}
		},
		// The wire mode the console edits: v1 (default header set) or v2. An env
		// override is absolute by design, so the panel refuses instead of writing
		// a file the relay would ignore. Same two-step write discipline.
		setWireMode: async (value) => {
			const chosen = normalizeWireMode(value);
			if (!chosen) {
				return {
					ok: false,
					title: "Modo de hilo inválido",
					lines: [`«${String(value ?? "")}» no es un modo de hilo. Elegí v1 o v2. Nada cambió.`],
				};
			}
			if (config.wireModeSource === "env") {
				return {
					ok: false,
					title: "El modo de hilo está fijado por el entorno",
					lines: ["RELAY_WIRE_MODE manda sobre el archivo: cambialo en el host, no acá."],
				};
			}
			if (!config.wireConfigPath) {
				return {
					ok: false,
					title: "No hay configuración que escribir",
					lines: ["El relay no recibió RELAY_CONFIG_PATH."],
				};
			}
			if (config.wireConfigPath === BRIDGE_CONFIG_PATH()) {
				const written = writeBridgeConfig({ wireMode: chosen });
				if (written) {
					refreshWireMode(config);
					return {
						ok: true,
						title: `Modo de hilo ${chosen} escrito`,
						lines: ["El relay lo toma en la próxima petición."],
					};
				}
				return {
					ok: false,
					title: "No se pudo escribir el modo de hilo",
					lines: ["writeBridgeConfig refused to write the config file."],
				};
			}
			try {
				const raw = readFileSync(config.wireConfigPath, "utf8");
				const parsed = JSON.parse(raw.startsWith("\ufeff") ? raw.slice(1) : raw);
				const nextFile = {
					...(parsed && typeof parsed === "object" ? parsed : {}),
					wireMode: chosen,
				};
				const temp = `${config.wireConfigPath}.panel-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
				writeFileSync(temp, JSON.stringify(nextFile, null, 2));
				renameSync(temp, config.wireConfigPath);
				refreshWireMode(config);
				return {
					ok: true,
					title: `Modo de hilo ${chosen} escrito`,
					lines: ["El relay lo toma en la próxima petición."],
				};
			} catch (error) {
				return {
					ok: false,
					title: "No se pudo escribir el modo de hilo",
					lines: [String(error?.message ?? error)],
				};
			}
		},
		// The watchdog switch the console edits. Accepts a boolean (toggle) or a
		// partial `{ enabled, intervalSeconds, model }` merged over the current
		// value, so the toggle never erases the model or the interval. Same
		// two-step write discipline as the exit mode.
		setWatchdog: async (value) => {
			const current = normalizeWatchdog(config.watchdog);
			const merged = value && typeof value === "object" ? { ...current, ...value } : { ...current, enabled: value === true };
			const next = normalizeWatchdog(merged);
			if (!config.warpConfigPath) {
				return {
					ok: false,
					title: "No hay configuración que escribir",
					lines: ["El relay no recibió RELAY_CONFIG_PATH."],
				};
			}
			if (config.warpConfigPath === BRIDGE_CONFIG_PATH()) {
				const written = writeBridgeConfig({ watchdog: next });
				if (written) {
					config.watchdog = next;
					return {
						ok: true,
						title: next.enabled ? "Watchdog activado" : "Watchdog desactivado",
						lines: [
							next.enabled
								? `Sondea cada ${next.intervalSeconds} s con el modelo ${next.model || "(sin modelo)"}.`
								: "El relay ya no sondea las salidas.",
						],
					};
				}
				return {
					ok: false,
					title: "No se pudo escribir el watchdog",
					lines: ["writeBridgeConfig refused to write the config file."],
				};
			}
			try {
				const raw = readFileSync(config.warpConfigPath, "utf8");
				const parsed = JSON.parse(raw.startsWith("\ufeff") ? raw.slice(1) : raw);
				const nextFile = {
					...(parsed && typeof parsed === "object" ? parsed : {}),
					watchdog: next,
				};
				const temp = `${config.warpConfigPath}.panel-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
				writeFileSync(temp, JSON.stringify(nextFile, null, 2));
				renameSync(temp, config.warpConfigPath);
				config.watchdog = next;
				return {
					ok: true,
					title: next.enabled ? "Watchdog activado" : "Watchdog desactivado",
					lines: [
						next.enabled
							? `Sondea cada ${next.intervalSeconds} s con el modelo ${next.model || "(sin modelo)"}.`
							: "El relay ya no sondea las salidas.",
					],
				};
			} catch (error) {
				return {
					ok: false,
					title: "No se pudo escribir el watchdog",
					lines: [String(error?.message ?? error)],
				};
			}
		},
		setWarpPool: async (value) => {
			const current = normalizeWarpPool(config.warpPool);
			const merged = value && typeof value === "object" ? { ...current, ...value } : current;
			const next = normalizeWarpPool(merged);
			if (!config.warpConfigPath) {
				return {
					ok: false,
					title: "No hay configuración que escribir",
					lines: ["El relay no recibió RELAY_CONFIG_PATH."],
				};
			}
			const summary = [
				`Reemplaza una salida parqueada solo si le queda más de ${next.minParkSecondsToReplace} s.`,
				`Piso de salidas usables: ${next.minUsableExits}.`,
				`Tope de reemplazos por tick: ${next.maxReplacesPerTick}.`,
			];
			if (config.warpConfigPath === BRIDGE_CONFIG_PATH()) {
				const written = writeBridgeConfig({ warpPool: next });
				if (written) {
					config.warpPool = next;
					return { ok: true, title: "Reemplazo actualizado", lines: summary };
				}
				return {
					ok: false,
					title: "No se pudo escribir el reemplazo",
					lines: ["writeBridgeConfig refused to write the config file."],
				};
			}
			try {
				const raw = readFileSync(config.warpConfigPath, "utf8");
				const parsed = JSON.parse(raw.startsWith("\ufeff") ? raw.slice(1) : raw);
				const nextFile = {
					...(parsed && typeof parsed === "object" ? parsed : {}),
					warpPool: next,
				};
				const temp = `${config.warpConfigPath}.panel-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
				writeFileSync(temp, JSON.stringify(nextFile, null, 2));
				renameSync(temp, config.warpConfigPath);
				config.warpPool = next;
				return { ok: true, title: "Reemplazo actualizado", lines: summary };
			} catch (error) {
				return {
					ok: false,
					title: "No se pudo escribir el reemplazo",
					lines: [String(error?.message ?? error)],
				};
			}
		},
		// S2 (panel-vivo): how many exits of the pool the relay may use. Same
		// two-step write discipline as the exit mode: canonical pointer through
		// writeBridgeConfig, otherwise a direct atomic merge of the target file.
		setMaxExits: async (value) => {
			const chosen = normalizeWarpMaxExits(value);
			if (!chosen || chosen > MAX_WARP_TUNING_VALUE) {
				return {
					ok: false,
					title: "Límite de salidas inválido",
					lines: [`Tiene que ser un entero entre 1 y ${MAX_WARP_TUNING_VALUE}. Nada cambió.`],
				};
			}
			if (!config.warpConfigPath) {
				return { ok: false, title: "No hay configuración que escribir", lines: ["El relay no recibió RELAY_CONFIG_PATH."] };
			}
			if (config.warpConfigPath === BRIDGE_CONFIG_PATH()) {
				const written = writeBridgeConfig({ warpMaxExits: chosen });
				if (written) {
					refreshWarpMaxExits(config);
					return { ok: true, title: `Límite de ${chosen} ${chosen === 1 ? "salida" : "salidas"} escrito`, lines: ["El relay lo toma en la próxima petición."] };
				}
				return { ok: false, title: "No se pudo escribir el límite de salidas", lines: ["writeBridgeConfig refused to write the config file."] };
			}
			try {
				const raw = readFileSync(config.warpConfigPath, "utf8");
				const parsed = JSON.parse(raw.startsWith("\ufeff") ? raw.slice(1) : raw);
				const next = { ...(parsed && typeof parsed === "object" ? parsed : {}), warpMaxExits: chosen };
				const temp = `${config.warpConfigPath}.panel-${process.pid}`;
				writeFileSync(temp, JSON.stringify(next, null, 2));
				renameSync(temp, config.warpConfigPath);
				refreshWarpMaxExits(config);
				return { ok: true, title: `Límite de ${chosen} ${chosen === 1 ? "salida" : "salidas"} escrito`, lines: ["El relay lo toma en la próxima petición."] };
			} catch (error) {
				return { ok: false, title: "No se pudo escribir el límite de salidas", lines: [String(error?.message ?? error)] };
			}
		},
		// S2 (panel-vivo): warp-minimal's pool size, written into its own config
		// file with every other key preserved and, when the running proxy declares
		// the hot-exit verbs, applied live without restarting it.
		setPoolSize: async (size) => resizeWarpPool(config, size),
		recycle: async () => manualWarpRecycle(config),
	};
}

// ---------------------------------------------------------------------------
// Per-model image MIME allowlist (relay-mime-allowlist S1-S3)
// ---------------------------------------------------------------------------
//
// A model declares which MIME types it reads in the vendor catalog's
// `modalities.input`, which is the same catalog `/models` serves. The vendor
// enforces it unevenly: `nemotron-3.5-super-vl-free` (png and jpeg only)
// answered 415 Unsupported Media Type for a GIF *in-band on a 200*, while
// `flint-v1.1-free` (text only) accepted a PNG it does not declare at all (L2).
// So the check cannot lean on the vendor, and the list is READ from the catalog,
// never hardcoded here.
//
// When the catalog says nothing usable about the model, nothing is refused
// (S3): a guess would break traffic that works today, and the reverse direction
// is not even enforced upstream.

/** The status for a refusal of our own: the vendor's answer for this is 415. */
const UNDECLARED_IMAGE_STATUS = 415;

/** S4: how long the allowlist waits for the catalog before it gives up.
 *
 *  A healthy read is tens of milliseconds, so this only ever fires on a stall —
 *  and a stall is the worse failure: it reads to the user as "this model hangs"
 *  and leaves nothing to act on, while a forwarded request that the vendor
 *  refuses at least says so. Short enough to stay inside a client's own patience
 *  (1.5 s, well under the 2 s ceiling S4 allows), long enough not to mistake a
 *  slow-but-working read for a dead one. */
const CATALOG_DEADLINE_MS = 1500;

/** `work` if it settles within `ms`, otherwise `undefined` (S4).
 *
 *  The read is never abandoned: `Promise.race` attaches its handlers as soon as
 *  it is called, so a catalog that resolves or rejects after the deadline is
 *  consumed instead of surfacing as an unhandled rejection, and the timer is
 *  cleared on both outcomes so no floating timer can outlive the request.
 *
 *  `onExpiry`, when given, is called as the deadline wins — the moment the
 *  caller's work stops being waited for — so that work can actually be
 *  cancelled instead of merely ignored (T3). It is never called when `work`
 *  settles first.
 */
async function withinDeadline(work, ms, onExpiry) {
	let timer;
	const deadline = new Promise((resolve) => {
		timer = setTimeout(() => {
			resolve(undefined);
			// After the resolve: the race is already decided, so the hook cannot
			// change its outcome, only end the work nobody is waiting for.
			if (typeof onExpiry === "function") onExpiry();
		}, ms);
	});
	try {
		return await Promise.race([work, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

/** Pure: the MIME of a `data:` URL, or `undefined` when it carries none.
 *
 *  A plain `http(s)` URL returns `undefined` on purpose: the relay never
 *  fetches it, so it cannot know which MIME the model will end up receiving,
 *  and an unknown MIME is never a reason to refuse (S3). */
export function dataUrlMime(url) {
	if (typeof url !== "string" || !url.startsWith("data:")) return undefined;
	const rest = url.slice("data:".length);
	let end = rest.length;
	for (const mark of [";", ","]) {
		const at = rest.indexOf(mark);
		if (at !== -1 && at < end) end = at;
	}
	const mime = rest.slice(0, end).trim().toLowerCase();
	return mime.length > 0 ? mime : undefined;
}

/** Pure: every image MIME the outbound body attaches, in the order it appears.
 *
 *  Both spellings an OpenAI-compatible client sends are read (`image_url` with
 *  an object, or the bare URL string), and anything whose MIME cannot be read
 *  from a `data:` prefix is simply absent from the list — never a refusal. */
export function attachedImageMimes(body) {
	const mimes = [];
	const messages = body && Array.isArray(body.messages) ? body.messages : [];
	for (const message of messages) {
		if (!message || typeof message !== "object") continue;
		const content = message.content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (!part || typeof part !== "object") continue;
			if (part.type !== "image_url" && part.type !== "image") continue;
			const imageUrl = part.image_url;
			const url =
				typeof imageUrl === "string"
					? imageUrl
					: imageUrl && typeof imageUrl === "object"
						? imageUrl.url
						: undefined;
			const mime = dataUrlMime(url);
			if (!mime || !mime.startsWith("image/") || mimes.includes(mime)) continue;
			mimes.push(mime);
		}
	}
	return mimes;
}

/** Pure: the image MIME types the catalog says `model` accepts.
 *
 *  `undefined` means the catalog says nothing usable about it — no entry, a
 *  read that failed, or no image MIME declared — and is never a reason to
 *  refuse (S3). A bare `image` capability token is not a MIME type: tokens are
 *  the vocabulary the hosts speak, so a token neither widens nor narrows this
 *  list. */
export function catalogImageMimes(catalog, model) {
	if (!catalog || catalog.ok !== true || typeof model !== "string" || model.length === 0) return undefined;
	const models = Array.isArray(catalog.models) ? catalog.models : [];
	const entry = models.find((candidate) => candidate && candidate.id === model);
	if (!entry) return undefined;
	const accepted = [];
	const input = Array.isArray(entry.input) ? entry.input : [];
	for (const value of input) {
		if (typeof value !== "string") continue;
		const mime = value.trim().toLowerCase();
		if (!mime.startsWith("image/") || accepted.includes(mime)) continue;
		accepted.push(mime);
	}
	return accepted.length > 0 ? accepted : undefined;
}

/** Pure: the refusal for the first attached image the model does not declare,
 *  or `undefined` when the request may go out.
 *
 *  The message names the refused MIME and the list that model does accept
 *  (S1): it is the whole diagnostic the client gets, since the vendor's own
 *  failure is an empty successful answer. */
export function undeclaredImageRefusal(mimes, accepted, model) {
	if (!accepted) return undefined;
	const refused = mimes.find((mime) => !accepted.includes(mime));
	if (!refused) return undefined;
	return {
		mime: refused,
		message: `model ${model} does not accept image type ${refused}; it accepts ${accepted.join(", ")}`,
	};
}

/** Refuse, before any outbound request, an image whose MIME the target model
 *  does not declare (S1). Returns the reply to send, or `undefined` to forward.
 *
 *  A request with no readable image MIME never reads the catalog, so today's
 *  text traffic keeps exactly one outbound call (S2). A catalog that cannot be
 *  read, an unknown model, and a model that declares no image MIME all let the
 *  request through untouched (S3), and so does a read that outlives
 *  `CATALOG_DEADLINE_MS` (S4).
 *
 *  The read carries a controller of its own, created here: one per request,
 *  never shared, because a module-scoped one would let this request's expiry
 *  cancel another request's read — a fail-open that only shows under load. */
async function refuseUndeclaredImage(body, config) {
	const attached = attachedImageMimes(body);
	if (attached.length === 0) return undefined;
	const model = body && typeof body.model === "string" ? body.model : undefined;
	const controller = new AbortController();
	let catalog;
	try {
		catalog = await withinDeadline(relayCatalog(config, controller.signal), CATALOG_DEADLINE_MS, () => {
			imageMimeChecksExpired += 1;
			logWarpEvent("image_mime_check_expired", {});
			controller.abort();
		});
	} finally {
		// Released either way: the deadline aborts a read that outlived it, and a
		// settled read is finished with its socket already. Aborting a fetch that
		// answered is a no-op, and an aborted one is a `return` inside
		// relayCatalog, so nothing here can throw.
		controller.abort();
	}
	const accepted = catalogImageMimes(catalog, model);
	const refusal = undeclaredImageRefusal(attached, accepted, model);
	if (!refusal) return undefined;
	// The MIME is not a body, a header, a key or a model name, so it is the only
	// part of this refusal the event log may carry.
	logWarpEvent("image_mime_refused", { mime: refusal.mime });
	return {
		status: UNDECLARED_IMAGE_STATUS,
		payload: { error: { message: refusal.message } },
	};
}

export async function handle(req, res, config) {
	// Hot reload (relay-warp-hot-reload): one cheap config re-read per request
	// drives both /health and /v1.
	refreshWarpMode(config);
	refreshWarpExitMode(config);
	refreshWarpPool(config);
	refreshWarpMaxExits(config);
	refreshWatchdog(config);
	refreshWireMode(config);

	const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");

	if (warpControlRoute(req.method, pathname) === "recycle") {
		const result = await manualWarpRecycle(config);
		// 409 is the honest status for a refused rotation: the request was well
		// formed, the relay's own state says no, and the body says which state.
		sendJson(res, result.ok ? 200 : 409, result);
		return;
	}

	// The console (S17): the bridge's own interface, served where the relay already
	// answers, so seeing the state and changing the mode needs no extra service,
	// port or dependency.
	if (pathname === PANEL_ROOT || pathname.startsWith(`${PANEL_ROOT}/`)) {
		const panel = await loadPanel();
		if (panel) {
			const body = req.method === "POST" ? await readPanelJson(req) : undefined;
			const answer = await panel.handlePanel({ method: req.method, pathname, body }, panelDeps(config));
			if (answer) {
				res.writeHead(answer.status, answer.headers);
				res.end(answer.body);
				return;
			}
		}
	}

	if (req.method === "GET" && pathname === "/health") {
		// S11: the capability decides everything below, and it is cached for a
		// minute, so a diagnostic read rarely asks the proxy anything at all.
		const warpExits = await warpExitsCapability(config);
		const warpBuild = await warpBuildIdentity(config);
		// Only a proxy that publishes the structured route is asked for the list: an
		// older binary has none, and asking it twice for nothing is a wasted hop.
		const exitsDetail = warpExits === "structured" ? await readWarpExitsDetail(config) : undefined;
		// S33: the marker stays `service` + `ok`; the extra fields let the
		// extension report which id is actually on the wire.
		sendJson(res, 200, {
			service: SERVICE,
			ok: true,
			version: RELAY_VERSION,
			sessionId: config.session,
			sessionSource: config.sessionSource,
			warpMode: config.warpMode,
			warpModeSource: config.warpModeSource,
			// S1 (exit-selection-modes): which mode names the exit. The panel reads
			// this and only this — one read path, per the peer contract.
			warpExitMode: normalizeWarpExitMode(config.warpExitMode) ?? DEFAULT_WARP_EXIT_MODE,
			warpMaxExits: normalizeWarpMaxExits(config.warpMaxExits) ?? null,
			wireMode: config.wireMode,
			warpProxy: config.warpProxy,
			warp429Streak: warp429Streak,
			// Gate-decode S3: `FreeUsageLimitError` is not evidence of quota. This field
			// carries what the relay can justify, not the label the vendor chose.
			gate429: classifyGate429({
				sessionSource: config.sessionSource,
				warp429Streak,
				parkedSeconds: Math.max(0, Math.ceil((localParkedUntil - Date.now()) / 1000)),
			}),
			warpRecycles: warpRecycles,
			warpResends: warpResends,
			// The ladder is invisible from outside for a different reason than the
			// counters above: a finished swap leaves the proxy snapshot healthy
			// again, so whether it ran, was disabled, or degraded is only knowable
			// from the process that ran it.
			warpSwaps: warpSwaps,
			// S23: the free round and its terminal 429, so a ladder that is quietly
			// burning requests or ending in refusals is readable here.
			warpCrossExitAttempts: warpCrossExitAttempts,
			warpTerminal429s: warpTerminal429s,
			warpSwapEnabled: warpSwapEnabledOverride ? WARP_SWAP_ENABLED : false,
			warpSwapUnsupported: warpSwapUnsupported,
			warpSwapInFlight: warpSwapInFlight,
			tunnelExit: tunnelExit ?? null,
			warpResendEnabled: WARP_RESEND_ENABLED,
			// S16: 0 means the local egress is free to use again. Reported as a
			// remaining window rather than a timestamp, because that is the number
			// a human reading /health actually wants.
			localParkedForMs: Math.max(0, localParkedUntil - Date.now()),
			// S12: the ledger in one glance — how many egresses are parked right now,
			// how long until the nearest one frees up, and the file it lives in.
			quotaLedger: {
				// D14: the pool as it stands, so the count can say how many parks
				// still correspond to a live exit. Undefined leaves it null.
				...quotaLedgerHealth(quotaLedger, exitsDetail, Date.now()),
				path: activeQuotaLedgerPath(),
			},
			// S11: what the proxy can actually answer. `legacy` means it has no
			// `/exits`, so nothing is preferred and nothing claims to be.
			warpExits: warpExits,
			// S29: which proxy build is answering, so "installed but not running"
			// becomes observable instead of inferred. null = no answer.
			warpBuild: warpBuild,
			// S9: how many of the listed exits carry an egress address the ledger can
			// key. A stale address still counts here — the exit exists, it is only not
			// preferable — so this number is not the routing switch.
			warpExitsDetail: { usable: countWarpExitAddresses(exitsDetail) },
			// S12: true only when the proxy can honour a credential AND at least one
			// exit was choosable for it on the last observation. Inert is reported as
			// inert instead of as a routing that does not exist.
			preferredRouting: warpExits === "structured" && preferredWarpExit(exitsDetail, quotaLedger, Date.now()) !== undefined,
			// The exit the last attempt actually named, so "preferred" can be read
			// apart from "preferable".
			preferredExit: preferredExitId ?? null,
			lastFailure: lastFailure ?? null,
			// T4: expiries since start, so an aborted MIME check is visible on
			// `/health` and not only to a test helper.
			imageMimeChecksExpired,
			tokenSaver: {
				enabled: config.tokenSaver !== false && process.env.RELAY_TOKEN_SAVER !== "0",
				...tokenSaverStats,
			},
			lastRequestTrace: lastRequestTrace ?? null,
			lastEgress: lastEgress,
			// S3/S6 (ladder-refill): the two things a human needs to understand a
			// storm after it passed - how much enrollment budget is left in the
			// window, and what the ladder did on its last run.
			refill: {
				used: enrollmentsInWindow(),
				max: REFILL_MAX,
				windowMs: REFILL_WINDOW_MS,
				open: enrollmentWindowOpen(),
			},
			lastLadder: lastLadder ?? null,
			pid: process.pid,
		});
		return;
	}

	if (req.method === "POST" && pathname.startsWith("/v1/")) {
		const trace = createRequestTrace(req, res, pathname, {
			onEnd: (record) => {
				lastRequestTrace = record;
			},
		});
		await forward(req, res, pathname, config, trace);
		return;
	}

	// The extension's only door to the vendor catalog. It goes through the relay
	// because the relay is what carries the wire headers and the egress; a second
	// direct path from the extension would be a second door to the same vendor.
	//
	// /v1/models is the same answer under the spelling every OpenAI-compatible
	// client asks for. Without it a standard client discovers this service as
	// "no models", which is a different fact from "the catalog is unreachable".
	if (req.method === "GET" && (pathname === "/models" || pathname === "/v1/models")) {
		const catalog = await relayCatalog(config);
		// 502, not 200-with-empty-list: a vendor that failed and a vendor that
		// genuinely offers nothing free are different answers to different
		// questions, and collapsing them would make the extension lie.
		sendJson(res, catalog.ok ? 200 : 502, catalog);
		return;
	}

	sendJson(res, 404, { error: { message: `no route for ${req.method} ${pathname}` } });
}

async function startServer() {
	const parsedPort = resolveListenPort();
	const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : DEFAULT_PORT;

	// S31: resolve the session before listening, so a missing id is a clear
	// startup failure instead of a 429 on the first request.
	const session = await resolveRelaySession();
	if (!session) {
		process.stderr.write(
			"pi-free-bridge relay: no OpenCode session id found — run OpenCode once, " +
				"or set PI_FREE_BRIDGE_SESSION_ID.\n",
		);
		process.exit(1);
	}

	// S10: the ledger is read once, before any request, so a restart re-parks what
	// the previous process already burnt instead of spending a request on it.
	loadQuotaLedgerAtStartup();
	// The local park is keyed by "local", not by the address that earned it:
	// re-check it at startup and on a timer while it is live, so a new public IP
	// is neither shown as parked nor keeps warp first in the order.
	void revalidateLocalPark().catch(() => {});
	const localParkTimer = setInterval(() => {
		void revalidateLocalPark().catch(() => {});
	}, LOCAL_PARK_RECHECK_MS);
	localParkTimer.unref?.();

	// relay-warp-hot-reload: when RELAY_WARP_MODE is a real env override the
	// mode is absolute (source "env") and the relay stays static, by design.
	// Otherwise the per-request hot refresh resolves it from the config file
	// the extension points at via RELAY_CONFIG_PATH.
	const envOverride = normalizeWarpMode(process.env.RELAY_WARP_MODE);
	const config = {
		upstream: process.env.RELAY_UPSTREAM || DEFAULT_UPSTREAM,
		session: session.sessionId,
		sessionSource: session.source,
		cwd: process.env.RELAY_CWD || process.cwd(),
		userAgent: process.env.RELAY_USER_AGENT || DEFAULT_USER_AGENT,
		apiKey: process.env.RELAY_API_KEY || "public",
		wireMode: resolveWireModeHot(
			process.env.RELAY_WIRE_MODE,
			readFileWireMode(process.env.RELAY_CONFIG_PATH || ""),
		),
		warpMode: resolveWarpModeHot(envOverride, readFileWarpMode(process.env.RELAY_CONFIG_PATH || "")),
		warpModeSource: envOverride ? "env" : "config",
		// S1 (exit-selection-modes): `warpExitMode` in the bridge config JSON, the
		// file the relay re-reads per request below. Absent means today's rule.
		warpExitMode: readFileWarpExitMode(process.env.RELAY_CONFIG_PATH || "") ?? DEFAULT_WARP_EXIT_MODE,
		warpPool: readFileWarpPool(process.env.RELAY_CONFIG_PATH || "") ?? normalizeWarpPool(undefined),
		warpMaxExits: readFileWarpMaxExits(process.env.RELAY_CONFIG_PATH || ""),
		watchdog: readFileWatchdog(process.env.RELAY_CONFIG_PATH || "") ?? normalizeWatchdog(undefined),
		watchdogConfigPath: process.env.RELAY_CONFIG_PATH || "",
		warpConfigPath: process.env.RELAY_CONFIG_PATH || "",
		wireConfigPath: process.env.RELAY_CONFIG_PATH || "",
		wireModeSource: normalizeWireMode(process.env.RELAY_WIRE_MODE) ? "env" : "config",
		warpProxy: process.env.RELAY_WARP_PROXY || WARP_PROXY_DEFAULT,
		warpHealthPath: process.env.RELAY_WARP_HEALTH_PATH || WARP_HEALTH_PATH_DEFAULT,
		tokenSaver: process.env.RELAY_TOKEN_SAVER !== "0",
	};

	// The watchdog's one-second cadence: the interval itself is config (down to
	// seconds), so the timer only checks whether the next tick is due. It re-reads
	// the file each second so an external edit applies without any request.
	const watchdogTimer = setInterval(() => {
		refreshWatchdog(config);
		void watchdogTick(config).catch(() => {});
	}, 1000);
	watchdogTimer.unref?.();

	const server = createServer((req, res) => {
		void handle(req, res, config).catch((err) => {
			sendJson(res, 502, { error: { message: err && err.message ? err.message : String(err) } });
		});
	});

	server.on("error", (err) => {
		const message =
			err && err.code === "EADDRINUSE"
				? `port ${port} is already in use — set PI_FREE_BRIDGE_RELAY_PORT to a free port`
				: err && err.message
					? err.message
					: String(err);
		process.stderr.write(`pi-free-bridge relay: ${message}\n`);
		process.exit(1);
	});

	server.listen(port, "127.0.0.1", () => {
		// The extension waits for exactly this line. Nothing else may reach stdout.
		process.stdout.write(`pi-free-bridge relay listening on http://127.0.0.1:${port}/v1\n`);

		// The parent keeps this pipe open; its death closes it and takes the relay
		// with it, so a crashed Pi never leaves an orphan (S26). A standalone run
		// has no parent, so `RELAY_STDIN_LIFETIME=off` detaches the lifetime: the
		// binary then keeps serving after stdin closes, as it does in a service.
		if (process.env.RELAY_STDIN_LIFETIME !== "off") {
			// Decide before resume(): resume() is what makes the EOF arrive, and by
			// then the evidence that it was never a lease is gone (#39).
			const live = stdinIsLiveLease({ isTTY: !!process.stdin.isTTY });
			process.stdin.resume();
			armStdinLifetime(process.stdin, live);
		}

		// The console's own door (S17), opted into by a port and nothing else.
		const panelPort = Number(process.env.RELAY_PANEL_PORT || 0);
		if (Number.isInteger(panelPort) && panelPort > 0) void startPanelDoor(panelPort, config);
	});
}

/** Does fd 0 belong to a parent that is holding it open?
 *
 *  The relay takes its lifetime from stdin: the editor holds the pipe open and
 *  its end means the owner is gone. A container starts the relay with stdin on
 *  /dev/null, which reads EOF straight away — an EOF that was never a lease
 *  ending, but that the old code could not tell apart from one.
 *
 *  `readableEnded` and `destroyed` are no help: both are false at startup for
 *  /dev/null, for a closed fd 0 AND for a live pipe, and only become true after
 *  the EOF they were supposed to predict. The fd itself is the evidence.
 *
 *  A socket counts, which is the part that is easy to miss: a pipe Node creates
 *  with `stdio: "pipe"` — what the extension spawns — reports isSocket, not
 *  isFIFO. Treating it as a hole would orphan a relay on every editor exit. */
export function stdinIsLiveLease({ isTTY = false, fstat = fstatSync } = {}) {
	if (isTTY) return true;
	try {
		const stat = fstat(0);
		return Boolean(stat.isFIFO?.() || stat.isSocket?.());
	} catch {
		// EBADF: nothing to lease from.
		return false;
	}
}

/** Arm the stdin lifetime handlers with the decision made once, at startup.
 *
 *  `isLive` false means the EOF this process is about to receive is a hole
 *  reading back at it, so it must not end the relay. `exit` is injectable so
 *  this can be tested without killing the test runner. */
export function armStdinLifetime(stdin, isLive, exit = (code) => process.exit(code)) {
	// One-shot latch: end, close and error are three spellings of the same
	// ending, and exit() must run once, not once per event.
	let fired = false;
	const onEnd = () => {
		if (!isLive || fired) return;
		fired = true;
		exit(0);
	};
	stdin.on("end", onEnd);
	stdin.on("close", onEnd);
	stdin.on("error", onEnd);
}

/** True when this file is the entry point, under both Node and Bun. */
function isDirectRun() {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return pathToFileURL(entry).href === import.meta.url;
	}
}

if (isDirectRun()) {
	startServer().catch((err) => {
		process.stderr.write(
			`pi-free-bridge relay: ${err && err.message ? err.message : String(err)}\n`,
		);
		process.exit(1);
	});
}
