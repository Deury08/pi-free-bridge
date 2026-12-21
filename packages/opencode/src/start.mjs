// Adapter startup: bring the machine's relay slot up to this package's copy
// (S1, S2, S8, S9). The shared core does the work; this module only hands it
// this package's own relay.mjs and never starts or owns a relay process.

import { ADAPTER_RELAY_SCRIPT, install } from "./core.mjs";

/** Materialize the packaged relay.mjs when Bun exists, or install the compiled
 *  binary when it does not. `deps` is forwarded so tests can inject a runtime
 *  and release collaborators without touching the network or a real home. */
export async function prepareRelay(deps = {}) {
	return install.prepareRelayRuntime({
		source: ADAPTER_RELAY_SCRIPT,
		...deps,
	});
}
