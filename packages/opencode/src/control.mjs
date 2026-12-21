// Relay control for the opencode adapter (multi-host-bridge T3).
//
// The implementation is host-neutral and lives in the core (`core/control.mjs`),
// because every adapter has the same second job. This module only re-exports it,
// so the adapter's own imports stay inside its package and there is exactly one
// copy of the relay-management code (S1).

import { control } from "./core.mjs";

export const API_KEY = control.API_KEY;
export const RELAY_PORT = control.RELAY_PORT;
export const UPSTREAM_URL = control.UPSTREAM_URL;
export const ensureEnvironmentRelay = control.ensureEnvironmentRelay;
export const recycleWarp = control.recycleWarp;
export const relayBaseUrl = control.relayBaseUrl;
export const relayRecycleUrl = control.relayRecycleUrl;
export const relayStatus = control.relayStatus;
