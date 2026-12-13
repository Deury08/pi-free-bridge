// Talking to the relay from opencode (multi-host-bridge T3, S3 and S4b).
//
// The second of the adapter's two jobs: make sure the environment's relay is up,
// read its state, and ask it to rotate the WARP exit. Every constant — the port,
// the upstream, the API key, the session resolution — comes from the shared core
// (S1: one relay, one copy of the code), and every collaborator is injectable so
// the tests exercise these functions without opening a socket or starting a
// process (S8).
//
// There is no migration here and there never will be: only Pi migrates the state
// layout (S12). This module reads the pointer through the core when it needs a
// session id and otherwise leaves the machine alone.

import {
	API_KEY,
	RELAY_HOST,
	RELAY_PORT,
	UPSTREAM_URL,
	ensureRelay,
	fetchRelayHealth,
} from "../../../core/relay.mjs";

/** The OpenAI-compatible base URL the host should be pointed at. The relay
 *  serves `/v1/...` on loopback, so this is the whole endpoint. */
export function relayBaseUrl(port = RELAY_PORT) {
	return `http://${RELAY_HOST}:${port}/v1`;
}

/** The recycle route the relay already publishes for manual rotation. */
export function relayRecycleUrl(port = RELAY_PORT) {
	return `http://${RELAY_HOST}:${port}/warp/recycle`;
}

/**
 * Read the relay's `/health`. Three outcomes, deliberately distinct: `healthy`
 * with the payload, `absent` when nothing answers, and never a fabricated body.
 * @param {{ fetchHealth?: (port: number) => Promise<Record<string, unknown> | undefined>, port?: number }} [deps]
 */
export async function relayStatus(deps = {}) {
	const port = deps.port ?? RELAY_PORT;
	const fetchHealth = deps.fetchHealth ?? ((target) => fetchRelayHealth(target));
	const health = await fetchHealth(port);
	return health ? { status: "healthy", health, port } : { status: "absent", health: undefined, port };
}

/**
 * Ask the relay to rotate the WARP exit.
 *
 * `recycled` means the relay said so. `refused` carries the relay's own reason
 * (a rotation already in flight is the common one). `unreachable` means the
 * request never got an answer. None of them throws: a managed action that fails
 * must be reportable, never a crashed host.
 *
 * @param {{ post?: (url: string) => Promise<{ ok: boolean, status: number, body?: Record<string, unknown> }>, port?: number }} [deps]
 */
export async function recycleWarp(deps = {}) {
	const port = deps.port ?? RELAY_PORT;
	const post = deps.post ?? defaultPost;
	try {
		const answer = await post(relayRecycleUrl(port));
		if (answer?.ok) return { status: "recycled", port, httpStatus: answer.status, body: answer.body };
		const reason =
			typeof answer?.body?.reason === "string"
				? answer.body.reason
				: typeof answer?.body?.error === "string"
					? answer.body.error
					: `relay answered HTTP ${answer?.status ?? "?"}`;
		return { status: "refused", port, reason, httpStatus: answer?.status, body: answer?.body };
	} catch (err) {
		return { status: "unreachable", port, reason: err?.message ?? String(err) };
	}
}

/** The one place a real request is made, so every test can replace it. */
async function defaultPost(url) {
	const res = await fetch(url, { method: "POST" });
	const body = await res.json().catch(() => ({}));
	return { ok: res.ok, status: res.status, body };
}

/**
 * Ensure the environment's relay is running.
 *
 * S3: the first host in an environment starts it and the rest find it by health
 * probe and reuse it, so this never forces a second instance. A failure is
 * returned with its reason instead of thrown — opencode must still start.
 *
 * @param {{ ensureRelay?: (input: Record<string, unknown>) => Promise<{ mode: string, url: string }>,
 *   port?: number, upstream?: string, cwd?: string }} [deps]
 */
export async function ensureEnvironmentRelay(deps = {}) {
	const ensure = deps.ensureRelay ?? ensureRelay;
	const port = deps.port ?? RELAY_PORT;
	try {
		const state = await ensure({
			port,
			upstream: deps.upstream ?? UPSTREAM_URL,
			cwd: deps.cwd ?? process.cwd(),
		});
		return { status: "ready", mode: state?.mode, url: state?.url ?? `http://${RELAY_HOST}:${port}`, port };
	} catch (err) {
		return { status: "failed", reason: err?.message ?? String(err), port };
	}
}

export { API_KEY, RELAY_PORT, UPSTREAM_URL };
