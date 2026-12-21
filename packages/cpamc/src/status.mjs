// The relay as CPAMC sees it (multi-host-bridge T4, S4b).
//
// The second of the adapter's two jobs, and the same one every host has: report
// the relay's state and ask it to rotate the WARP exit. The implementation is the
// core's (`core/control.mjs`), so there is one copy of it and CPAMC behaves
// exactly like Pi and opencode — including reporting an unreachable relay instead
// of throwing.

import { control } from "./core.mjs";

export const API_KEY = control.API_KEY;
export const RELAY_PORT = control.RELAY_PORT;
export const UPSTREAM_URL = control.UPSTREAM_URL;
export const recycleWarp = control.recycleWarp;
export const relayBaseUrl = control.relayBaseUrl;
export const relayRecycleUrl = control.relayRecycleUrl;
export const relayStatus = control.relayStatus;

/**
 * Everything a management screen needs in one answer: the address the adapter
 * points CPAMC at, whether something answers there, and what it says.
 *
 * The address is reported even when nothing answers — "there is no relay at this
 * URL" is the actionable fact, and it is lost if the URL is only printed when
 * the relay is up.
 *
 * @param {{ fetchHealth?: (port: number) => Promise<Record<string, unknown> | undefined>, port?: number,
 *   registered?: readonly string[] }} [deps]
 */
export async function describe(deps = {}) {
	const port = deps.port ?? RELAY_PORT;
	const status = await relayStatus({ fetchHealth: deps.fetchHealth, port });
	const baseUrl = relayBaseUrl(port);
	if (status.status !== "healthy") {
		return { status: "absent", baseUrl, port, registered: deps.registered ?? [] };
	}
	return {
		status: "healthy",
		baseUrl,
		port,
		health: status.health,
		registered: deps.registered ?? [],
	};
}
