# watchdog — opt-in exit probing with a tiny request

> Spec doc for the opt-in watchdog: every tick the relay probes every usable
> WARP exit with one minimal request; an exit answering 429 is parked and
> replaced (hot-exit) according to the exits the proxy can raise. Reflected in
> the panel and toggled from the panel and both host menus.

## Specs

**S1** — original request, verbatim:
> ADEMAS QUIERO PONER UNA OPCION QUE SE ACTIVE Y ASI EL RELAY VA PROBANDO CON UNA PETICION LAS SALIDAS Y ASI SI HAY UNA CON 429 LA PARQUEA Y PIDE OTRA SEGUN LAS SALIDAS QUE SE PUEDEN LEVANTAR ESTO SE DEBE REFLEJAR EN EL PANEL, ES COMO UN TIPO DE WHASDOG , SE HACE CON EL ULTIMO MODELO QUE SE HIZO LA ULTIMA PETICION, QUE CREES?

**S2** — interval configurable in seconds: "CONGIGURABLE HASTA SEG".

**S3** — every usable exit is probed on each tick: "Todos los exits usables por tick".

**S4** — fixed configurable probe model: "Modelo fijo configurable".

**S5** — toggle lives in the panel and in the OpenCode and Pi menus: "EN EL PANEL Y EN LOS MENUS DE OPENCODE Y DE PI".

## Tasks

| ID | Spec | Route | Description |
|----|------|-------|-------------|
| T1 | S2, S4 | inline | Watchdog config (`enabled`, `intervalSeconds`, `model`) read from the bridge config JSON, module state, default off |
| T2 | S1, S3 | inline | Probe every usable exit each tick: minimal gate-conformant request through that exit; on 429 park it per model and trigger the existing hot-exit replace |
| T3 | S1 | inline | Publish watchdog state in `/panel/state` (and `/health`): enabled, interval, model, last tick, per-exit last probe |
| T4 | S5 | inline | Panel: toggle + watchdog view in the console |
| T5 | S5 | inline | Pi menu: toggle the watchdog |
| T6 | S5 | inline | OpenCode plugin menu: toggle the watchdog |
| T7 | S1–S5 | inline | Docs (`docs/tecnico.md`) and tests |

## Log

L1: User request (verbatim, S1).

L2: User decisions on the design questions — interval: "CONGIGURABLE HASTA SEG"; scope: "Todos los exits usables por tick"; model: "Modelo fijo configurable"; toggle: "EN EL PANEL Y EN LOS MENUS DE OPENCODE Y DE PI".

L3: Context before this doc: the local-park IP revalidation fix landed in the same working tree (not committed): `local_ip` in the ledger, echo + `revalidateLocalPark`, tests 780/780.

L4: Implementation decisions inside the scope of S1–S5:
- Config: `watchdog` in the bridge config JSON (`~/.pi/agent/pi-free-bridge.json`), shapes `false`/absent (off), `true` (on with defaults) or `{ enabled, intervalSeconds, model }`. Interval clamp 1..86400 s, default 60; a non-positive/non-numeric interval falls back to the default instead of a busy loop. Hot-reloaded per request and re-read every second by the timer.
- Probe: one request per usable exit (`isWarpExitChoosable` + `cleanWarpExits`), body `watchdogProbeBody` = `model`, `stream: true`, `max_tokens: 1`, `messages` with `ensureEnvBlock`, `ensureGateTools` (read tool + `tool_choice: "none"`). Each probe carries that exit's credential (`proxyUrlWithExit`); no ladder counters touched (`warpCrossExitAttempts`/`warp429Streak`/`lastRequestTrace`/`preferredExitId`).
- On 429: `parkWarpExitOn429(config, exit, response, model)` writes the per-model park. Then, only if `hotExitCapable(snapshot)` (`capabilities.exit_control.add && remove`), `retireWarpExit` (DELETE `/exit/<id>?drain=true`) and `addWarpExits(config, 1)` (POST `/exits`) per parked exit. Ticks are single-flight (`watchdogState.running`).
- Model: if `model` is empty, the tick picks the first `/free/i` model of the relay catalog; the run is skipped with `no_model` when the catalog has none.
- Panel: `/panel/state` gains `watchdog` (config + live state: running, lastTickAt, probes, parks, lastError, lastHotExit, per-exit last probe). Console: block «Watchdog de salidas» with toggle (`POST /panel/watchdog`, body `{ enabled }` or a partial `{ intervalSeconds, model }`) and per-exit last status.
- Menus: `core/menu.mjs` action `set-watchdog` (choice on/off, keeps stored model/interval) surfaces in the OpenCode plugin automatically (TUI is data-driven from `menuActions()`); Pi (`index.ts`) gets `MENU_ITEMS` entry `Watchdog: on / off` (`MENU_WATCHDOG = 10`) in the WARP sector with its own select prompt.
- Ownership: `odd/tasks/ownership.md` records the new regions (relay.mjs watchdog block/timer/refresh/panel mutator, core/menu.mjs, core/panel.mjs, index.ts menu entry, test/watchdog.test.mjs).

L8: Replacement policy (user: not switching on short parks, editable from the panel). `warpPool` config block (`minParkSecondsToReplace` 600 s default, `minUsableExits` 1, `maxReplacesPerTick` 2), `normalizeWarpPool`/`readFileWarpPool`/`refreshWarpPool`, `exitParkRemainingMs`, `replacePolicyForParkedExit` (`short_park`, `pool_floor`, `long_park`); shared by the watchdog tick (hotExit entries carry `retired`, `reason`, `remainingMs`; logs `watchdog_replace_decisions`) and `hotRetireParkedExits` (returns `skipped` so callers do not recycle when the park is short; logs `hot_exit_skipped`). Panel: block «Reemplazo de salidas parqueadas» with three numeric inputs, `POST /panel/warp-pool` (400 on out-of-range/empty, 503 unwired, 409 refused), `panelDeps.setWarpPool` persists with the same two-step write discipline; `settings.warpPool` published. Tests: 6 new across `test/watchdog.test.mjs` and `test/core-panel.test.mjs`; `test/panel-state.test.mjs` updated; suite 797/797.

L7: Local IP check folded into the watchdog tick (user: "ESTO PODRIA TAMBIEN REVISAR LA IP LOCAL SI CAMBIA LA VERIFICA ESTO ES EN MODO AUTOMATICO"). `verifyLocalIp({now, echo})` samples the echo, records `localIpObserved {ip, at}` (reset in `resetWarpStateForTests`), reuses `revalidateLocalPark` to lift a live local park whose `local_ip` moved, and the panel publishes `egress.local.ip` / `ipCheckedAt` plus `egress.now.ip` / `ipCheckedAt`. `watchdogTick` samples it on every tick (before model lookup) and reports `localIp` / `localUnparked`. `RELAY_LOCAL_IP_ECHO_URL` overrides the echo URL for tests. Tests: local-IP coverage in `test/watchdog.test.mjs`; full suite green.

L9: Review follow-up for L7. The L7 Docker log now redacts the operator's public address to a placeholder and omits session identifiers. `verifyLocalIp` treats a throwing echo as no answer, returns no stale `ip` when unchecked, and documents that the synthetic echo thunk reuses one sample. `runWatchdogTick` samples the local IP before resolving a model, records echo failures via `watchdog_local_ip_failed`, and always reports `localUnparked` as a boolean. `egress.now` local snapshots include `ipCheckedAt`. Tests cover a throwing echo and a tick with no resolvable model. Docker full-environment run (`pfb-full`, real `warp-minimal` + Pi 1.11.0 + OpenCode 2.5.1): both hosts answered `ok`, panel showed `warpMode: "auto"`, `wireMode: "v2"`, local IP present, watchdog `probes: 5`, `parks: 5`, and local egress parked from the real 429.

L10: Remaining non-blocking review advisories addressed. The echo is throttled to `LOCAL_PARK_RECHECK_MS` via `localIpSampleDue` (seeded observations do not count as an echo attempt), runs alongside model lookup and exit detail, and a live park needs two matching mismatching samples before lifting (`local_ip_unconfirmed`); `loadQuotaLedgerAtStartup` seeds `localIpObserved` from the persisted `local_ip`; the panel renders the checked age for the local egress. Tests cover throttling, flapping confirmation, ledger seeding and panel rendering/escaping. `localUnparked` remains a boolean field; echo failures still log `watchdog_local_ip_failed`.

L6: Docker end-to-end (2026-12-31): image `pfb-watchdog` (oven/bun:1 + repo `relay.mjs`/`core/`) run with a fake WARP proxy + upstream on port 19000 (exit_control add/remove, exits warp-a/warp-b, warp-a answers 429 once). Watchdog active with interval 2 s and model `m1`: 18 probes, 1 park, `DELETE /exit/warp-a?drain=true` + `POST /exits`, replacement `warp-c` in pool and usable, ledger park for warp-a under `parked_by_model.m1`, `/panel/state.watchdog` and `parked` show it, and `POST /panel/watchdog {enabled:false}` stops probing while keeping `model` in `config.json`. `ALL WATCHDOG CHECKS PASSED`.

L5: Evidence — `node --test test/watchdog.test.mjs` 7/7; `test/core-panel.test.mjs` + `test/core-menu.test.mjs` 74/74; `test/relay.test.mjs` 475/475 (the Pi-menu tests were updated for the 11th `MENU_ITEMS` entry and the WARP sector now naming `MENU_WATCHDOG`); full suite 790/790 pass, 0 fail (42 s).


L11: Requirement update (user: "EL WHASDOG VIENE POR DEFECTO ENCENDIDO , ADEMAS EN EL PANEL DEBEN ESTAR TODAS LAS CONFIG PARA CAMBIAR TAMBIEN EL TIEMPO DEL WAHSDOG ETC" y "TAMBIEN EL PANEL DEBE ARREGLARSE LA DISTRIBICION PARA QUIE SEA INTUITIVA Y SE PUEDA ENTENDER Y MANEOBRAR FACIL"). Specs y tareas en `odd/tasks/panel-watchdog-config.md`. `normalizeWatchdog` ahora devuelve `{enabled:true, intervalSeconds:60, model:""}` si la clave falta, es `true`, un objeto sin `enabled:false`, o una forma desconocida; solo `false` / `enabled:false` lo apagan. El panel expone intervalo (`watchdog-interval`, 1..86400) y modelo (`watchdog-model`) con `POST /panel/watchdog` parcial, además de `wireMode` (`select#wire-mode` + `POST /panel/wire-mode` + `panelDeps.setWireMode`). Ver `docs/tecnico.md` y la suite completa.
