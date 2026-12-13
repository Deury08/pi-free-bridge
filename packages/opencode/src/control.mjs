// Relay control for the opencode adapter (multi-host-bridge T3).
//
// The implementation is host-neutral and lives in the core (`core/control.mjs`),
// because every adapter has the same second job. This module only re-exports it,
// so the adapter's own imports stay inside its package and there is exactly one
// copy of the relay-management code (S1).

export {
	API_KEY,
	RELAY_PORT,
	UPSTREAM_URL,
	ensureEnvironmentRelay,
	recycleWarp,
	relayBaseUrl,
	relayRecycleUrl,
	relayStatus,
} from "../../../core/control.mjs";
