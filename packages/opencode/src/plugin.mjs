// The entry point opencode loads (multi-host-bridge T3).
//
// Everything here is wiring: the two jobs live in `models.mjs` (register the
// catalog on the platform) and `control.mjs` (manage and talk to the relay). This
// file exists so opencode finds a plugin with a stable id and a `setup`, and so
// the schema constructors arrive from the host that owns them instead of being
// re-implemented.
//
// opencode 2.x contract (`@opencode/plugin` 2.0.4, `dist/promise/plugin.d.ts`):
//   interface Plugin { readonly id: string; readonly setup: (ctx: Context) => Cleanup | void }
// `define()` only brands that object, so nothing here is host-specific.

import { Model, Plugin, Provider } from "@opencode/plugin";

import { relay } from "./core.mjs";
import { PROVIDER_ID, applyCatalog } from "./models.mjs";
import { ensureEnvironmentRelay, relayBaseUrl } from "./control.mjs";
import { prepareRelay } from "./start.mjs";

const { API_KEY, RELAY_PORT, fetchRelayCatalog } = relay;

/** Read the relay's catalog, distinguishing "no free models" from "could not ask".
 *  The core owns the route and the fallbacks; the adapter only passes its signal. */
function readCatalog(signal) {
	return fetchRelayCatalog(signal);
}

export default Plugin.define({
	id: PROVIDER_ID,
	async setup(ctx) {
		// S1/S8/S9: on start, bring the machine's relay slot up to this package's
		// own relay.mjs (or the compiled binary when Bun is absent). This never
		// starts a relay and never runs a copy from node_modules.
		const prepared = await prepareRelay();
		if (prepared.status === "failed") {
			console.error(`pi-free-bridge: relay slot was not updated — ${prepared.reason}`);
		}

		// S3: join the environment's relay if one is already serving, start it if
		// this is the first host. A failure is reported through the catalog path
		// below rather than thrown: a host that cannot reach the relay must still
		// open, with its other providers intact.
		const ready = await ensureEnvironmentRelay({ port: RELAY_PORT });
		if (ready.status !== "ready") {
			console.error(`pi-free-bridge: relay unavailable — ${ready.reason}`);
		}

		const catalog = await readCatalog();

		// S4a: one transform, applied once per registration. opencode calls it when
		// providers are resolved, so the picker reflects the catalog without the
		// adapter owning any host state.
		const registration = await ctx.provider.transform((providers) => {
			applyCatalog(providers, catalog, { Provider, Model }, {
				baseURL: relayBaseUrl(RELAY_PORT),
				apiKey: API_KEY,
			});
		});

		// Returning the cleanup is the 2.x way to unregister: opencode calls it when
		// the plugin is reloaded or removed, so a reload never stacks transforms.
		return async () => {
			await registration?.dispose?.();
		};
	},
});
