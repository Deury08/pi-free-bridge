// Native adapter startup: bring the machine's relay slot up to this package's
// copy (S1, S2, S8, S9). CPAMC has no plugin hook, so a native install calls
// this once before writing the provider block. The replica in Docker is
// different on purpose (S12): its entrypoint keeps the in-container relay path
// from `container.mjs` and does not use the host slot.

import { ADAPTER_RELAY_SCRIPT, install } from "./core.mjs";

/** Materialize the packaged relay.mjs when Bun exists, or install the compiled
 *  binary when it does not. `deps` is forwarded for injected tests. */
export async function prepareRelay(deps = {}) {
	return install.prepareRelayRuntime({
		source: ADAPTER_RELAY_SCRIPT,
		...deps,
	});
}
