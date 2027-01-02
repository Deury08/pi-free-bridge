# CHANGELOG

> Archived history from the GitHub releases (they were removed in 2026-11-02 —
> `pi install` pulls this repository directly from `master`, so binary releases
> were no longer needed). Content is verbatim from the GitHub release bodies.

## 0.9.3

- **IP local real en el panel y sin texto de telemetría**: `Egress actual` muestra `IP local`, `estado local` y `IP local comprobada` también cuando el tráfico sale por WARP; `relay.gate429` y `relay.localParkedForMs` usan el mismo `localParkedForMs` (memoria + ledger) que `egress.local` para no mostrar la IP local como libre si está parkeada en el ledger; el encabezado cambia «telemetría en vivo» por «estado en vivo».

## 0.9.2

- **Watchdog encendido por defecto y panel completo**: el watchdog de salidas ahora viene activo salvo `"watchdog": false` o `enabled: false`; el panel expone el intervalo (`watchdog-interval`, `1..86400` s) y el modelo del watchdog, el modo de hilo (`wireMode` `v1`/`v2` vía `POST /panel/wire-mode`), el modo/reparto WARP, el tope de salidas, el pool del proxy y la política de reemplazo. La consola se reorganiza en Estado y egress, Configuración por tarjetas, Actividad y Modelos, manteniendo accesibilidad y breakpoints 1100/900/700/380.
- **Redimensionado en caliente del pool WARP**: `POST /panel/pool-size` aplica el nuevo tamaño sobre el proxy en marcha (`POST /exits` / `DELETE /exit/<id>?drain=true`) cuando declara `exit_control`, guarda `pool_size` para el próximo arranque y publica el `desired` real del proxy con origen `proxy` o `config`.
- **Espera acotada tras un 429**: `waitForPoolReplacement` usa el reloj de la petición (o `rotationTimeoutMs` si no hay reloj), lee `/health` dentro del presupuesto restante y entrega el 429 original byte-exacto si se agota, sin quedar colgado cuando WARP no puede enrolar un reemplazo.
- **Endurecimiento WARP adoptado de LarpCode (MIT)**: guardia diagnóstico de ruta directa vs túnel, runner de hijos no bloqueante con timeout y escalación de abort/kill, identificación y verificación de PID antes de la política de parada, canonicalización de IPs de egress para claves de cuota, rechazo de salidas nuevas que caen en una IP quemada, historial persistente de rotaciones, smoke test con proxy real y atribución de licencia.
- **Consola viva y veraz**: refresco sin recarga de salidas, parqueadas y egress actual; acciones con resultado real, errores honestos y cancelación de Reciclar con `Escape`.

## 0.9.1

- **Watchdog opt-in de salidas WARP**: apagado por defecto y configurable con la clave `watchdog` (`true` o `{ "enabled", "intervalSeconds", "model" }`; intervalo `1..86400` s, default 60). En cada tick sondea todas las salidas usables con una petición mínima, parquea por modelo la salida cuyo 429 es propio, publica su estado en el panel y puede retirar/reemplazar salidas parkeadas en caliente cuando el proxy declara `exit_control`. Se enciende y se pausa desde el panel, el menú de Pi y el de opencode.
- **Reemplazo condicional de salidas parqueadas (`warpPool`)**: espera los parqueos cortos (`minParkSecondsToReplace`, default 600), respeta un piso de salidas usables (`minUsableExits`, default 1) y un tope de reemplazos por tick (`maxReplacesPerTick`, default 2); compartido por el watchdog y el tráfico real, editable en vivo desde el panel.
- **Parqueo local atado a la IP pública**: el ledger guarda `local_ip`, revalida al arrancar y cada 5 minutos con un echo de IP, y levanta el parqueo local solo cuando la dirección cambió (confirmado con dos muestras para ignorar respuestas flapping). El watchdog verifica la IP local en modo `auto`, como máximo cada 5 minutos, y el panel muestra la última IP comprobada con su edad.

## 0.9.0

- **El panel no sondea el proxy WARP cuando WARP está apagado**: con
  `warpMode: "off"`, `GET /panel` y `GET /panel/state` ya no llaman a
  `/health` ni `/exits` del proxy (dos timeouts de ~2 s por request); responden
  con el `pool_size` del archivo, el ledger y el estado local. Con `auto` y `on`
  siguen consultando el proxy como antes.

## 0.8.9

- **Reparación en caliente de salidas WARP parkeadas**: cuando una salida está en
  `cooldown` y el proxy declara `capabilities.exit_control.add` y `.remove`, el relay
  da de baja sólo esa salida (`DELETE /exit/<id>?drain=true`), pide una nueva
  (`POST /exits`) y espera a que haya una salida nueva usable antes de reenviar,
  sin reciclar el pool ni cortar las salidas sanas. Si el proxy no declara los
  verbos (build legacy) o la baja/alta falla, cae al recycle de siempre. El barrido
  manual, la rotación y la recuperación automática comparten el camino y registran
  eventos `exit_remove_*`, `exit_add_*` y `hot_exit_*`; `removing` y `starting`
  quedan fuera de los objetivos de swap y del bloqueo de reciclado.
- **El relay adopta un relay sano que ya escucha en el puerto**: al arrancar espera
  la salida del hijo fallido y reutiliza el relay que ya atiende el puerto
  (`mode: "reused"`) en vez de fallar con «port 8788 is already in use — set
  PI_FREE_BRIDGE_RELAY_PORT to a free port».

## 0.8.8

- **El script inline del panel vuelve a parsear**: el log de actividad se emitía con
  un salto de línea literal dentro del `<script>`, lo que rompía la sintaxis que
  recibe el navegador y dejaba muertos todos los controles del panel; ahora el `join`
  se emite escapado y un test comprueba que el script renderizado parsea.

## 0.8.7 — ajustes de WARP desde el menú y link al panel

- **Tope de salidas WARP y Pool del proxy WARP en el menú**: la sección WARP de
  `/free-bridge` (Pi) y del menú de opencode ofrece las dos mismas perillas que el
  panel — `warpMaxExits` (tope de salidas del pool) y `pool_size` (tamaño del pool
  del proxy WARP), enteros `1..64`. El tope aplica en la próxima petición (el relay
  lo re-lee por request); el pool lo toma el proxy WARP al reiniciarse. La
  validación y la escritura son las del panel (`writeBridgeConfig` y
  `writeWarpPoolSize`, ahora en `core/relay.mjs` como fuente única).
- **Link al panel al final del menú**: debajo de las secciones aparece siempre
  `Panel web: http://127.0.0.1:8788/panel` (según el puerto del relay); al elegirlo
  se abre el panel en el navegador (best-effort `xdg-open`/`open`/`cmd start`) y la
  URL queda visible para copiar.

## 0.8.6

- Panel web inline sin assets externos, con la versión de relay disponible en el
  slot (`availableRelayVersion`), controles de tope de salidas y pool visibles y
  consola viva con vistas Salidas / Parqueadas / Egress.
- El e2e de Docker (CI `container-e2e`) cubre Pi y opencode: `node:24` + bun +
  `@opencode/cli@2.5.1`, adaptador desde su tarball, slot `0.8.0` roto sembrado,
  10 modelos, closure del slot, `/health` con la versión del paquete y prompt real.

## 0.8.5

- Tope de salidas y pool del proxy acotados a `1..64` (`MAX_WARP_TUNING_VALUE`) en
  rutas y writers del panel.
- Escritura atómica del panel con nombre temporal sin colisión (`pid` + sufijo
  aleatorio) en los writers de `relay.mjs`.

## 0.8.4

- Panel vivo: consola que refresca sin recargar, vistas Salidas / Parqueadas /
  Egress y controles para `warpMaxExits` y `pool_size` (`POST /panel/max-exits`,
  `POST /panel/pool-size`), con guardia de origen/loopback y escritura atómica.

## 0.8.3

- El slot versionado incluye `package.json` con su versión, para que `/health`
  informe la versión del slot y el podado de slots viejos funcione.
- CI con los dos jobs obligatorios: `unit` (`node --test test/*.test.mjs`) y
  `container-e2e` (e2e en Docker).

## 0.8.2

- `materializeRelayScript` escribe el slot como directorio
  `relays/relay-<versión>/{relay.mjs, core/*.mjs, package.json}`, con el puntero
  `relayScript` apuntando a `relays/relay-<versión>/relay.mjs` y podado de slots y
  archivos viejos.

## 0.8.1

- `relayScriptPath` sólo acepta un slot si existe toda la closure de imports
  relativos al lado del `relay.mjs` (`loadable`); si falta, cae al relay empaquetado.

## 0.8.0

- Puente multi-host: core compartido (`core/*.mjs`: relay, warp, state, control,
  menu, panel, migrate, download, relay-install), `relay.mjs` raíz y adaptadores
  `opencode-free-bridge` (plugin de opencode con provider y menú `/free-bridge`) y
  `cpamc-free-bridge` (escribe el bloque del provider en `config.yaml` de CPAMC).
- Auto-actualización del relay por extensión: cada extensión trae su `relay.mjs` y
  materializa el slot si su versión es estrictamente mayor; un solo relay por
  máquina en `127.0.0.1:8788`, nunca en `0.0.0.0`.
- Panel web servido por el relay en `/panel` (sólo lee `/health` del relay).
- Paridad de menú entre Pi y opencode sobre el modelo compartido de `core/menu.mjs`.

## 0.4.0 (unreleased)

- **`system`, not `developer`, for every `oc-sdk-zen` model**: each registered
  model now carries a provider-wide `compat` default — `supportsDeveloperRole:
  false` and `maxTokensField: "max_tokens"` — merged under the family fields, so
  `deepseek` keeps `allowsSyntheticReasoningContentForToolCalls: false` and
  `kimi` keeps `requiresReasoningContentForToolCalls: true` plus
  `thinkingFormat: "zai"`. Left undefined, `pi-ai`'s `detectCompat` read the
  loopback `baseUrl` and the provider's own id as a standard endpoint and
  resolved both the other way, so every `reasoning` model went out with
  `role: "developer"` and `max_completion_tokens`. Measured through the relay on
  2026-10-14: with `system`, 11/11 registered models answer `200` SSE; with
  `developer`, 10/11 — `inkling-2-small-free` returns `400 upstream failed:
  [airlock_error] invalid request: unknown variant 'developer', expected one of
  'system','user','assistant','tool'`. OpenCode's own client sends `system` for
  all 134 models, so that is the gate's real contract. Other providers
  (`nvidia`, `opencode-go`) are untouched, where `developer` may be correct.

- **A targeted swap before the hard rotation**: a WARP `429` is now attributed to
  the exit that served it through the proxy's monotonic `served` counter, and the
  ladder replaces only that exit (`POST /swap`) plus one resend, falling back to
  the pool-wide `/recycle` only when the fresh exit refuses too. One enrollment
  instead of N, no stream cut, and the pool is never left without a healthy exit.
  Attribution is deliberately conservative: a doubtful map means no rotation at
  all rather than a swap aimed at an innocent exit, and the manual command stays
  as the forced escape. A `202` carrying `ok:false` is a refusal and spends
  nothing, a `409`/`404` is a real answer that is not insisted on, and a proxy
  without `/swap` (older binary, or the WireGuard stack answering `501`) is
  detected once, warned once, and the relay keeps rotating. `RELAY_WARP_SWAP=0`
  is the kill switch and `RELAY_WARP_SWAP_MIN_RETRY_AFTER_MS` decides how
  short a `retry-after` makes waiting cheaper than enrolling.

- **No cool-downs, and a swap judged by the pool it left behind**: both the
  swap's 60 s and the recycle's 5 min cool-downs are gone, from the automatic
  ladder and from the manual command. Measured on one machine: eighteen device
  enrollments in fifty-five minutes produced no rate-limit refusals, while the
  cool-downs only ever blocked useful recovery — a command that wanted the cheap
  step was refused for the sake of the expensive step it was not going to run.
  The only wait left is the one for in-flight deliveries, plus mutual exclusion,
  neither of which is a timer. A swap is also no longer judged inline: the
  proxy's drain holds its exit for up to 120 s, so a short settle budget labelled
  healthy swaps as stranded. The verdict is deferred to the next ladder run and
  measured by how many exits the pool can still serve, never by exit id, because
  a re-enrolment publishes a new one.

- **Manual recovery sweeps by cheapest step**: the command now reads the pool and
  decides instead of always tearing it down. One usable exit, or any exit parked
  in the proxy's thirty-minute cooldown, means recycle — re-enrolling fresh exits
  is the only thing that clears those parks. Otherwise it swaps the exit in use,
  re-reads the pool after each accepted swap, and stops at one usable exit: a
  drain holds its exit for up to two minutes, so draining every exit at once is
  exactly how a pool ends up with nothing to serve. Each step is reported.

- **Manual WARP rotation, by the same path as the automatic one**: new
  `/free-bridge-warp-recycle` command, backed by a loopback `POST /warp/recycle`
  route on the relay. It exists because the only manual recovery a burnt exit had
  was a raw `POST /recycle` straight to the proxy, which skips the drain and tears
  down every stream multiplexed over the tunnel. The command now waits for
  in-flight deliveries, reads the pool and sweeps by cheapest step, and reports
  each step instead of streak, recycles and remaining cool-down. The
  relay binds `127.0.0.1` only, so the route needs no token.
- **The relay can keep an event log on disk**: `RELAY_LOG_FILE` writes one JSON
  object per line for every WARP decision that costs something — a `429`
  observed, a rotation asked for or refused (with its reason), the resend, the
  local-egress parking, the final delivery. Until now every one of those
  diagnostics went to a pipe the parent drained, so an incident died with the
  turn that hit it. Off by default, rolls at 5 MB keeping one `.1`, and never
  records bodies, headers or prompts.

- **Rotation waits for in-flight WARP deliveries**: `/recycle` replaces the exit,
  and that kills every stream multiplexed over it. A response that already
  passed the gate completes on its own, so the relay now waits until nothing is
  being delivered over WARP before rotating — no clock on that wait, only a
  120s valve for a hung stream (well under Pi's 5-minute idle timeout). The
  `POST /recycle` goes *after* the wait: sending it first tears the tunnel down
  and makes the wait pointless. Only accepted responses (`status < 400`) are
  counted; a request still waiting for headers already gets its own `429` on the
  burnt IP and waiting for it would buy nothing. Both rotation paths wait — the
  resend and the `auto` streak rotation that fires when a warp 429 already fell
  back to a local success — and a client that already left aborts the rotation
  instead of costing every other tenant its retry.

- **Park a rate-limited local egress until its reset**: a `429` on the LOCAL
  egress means that physical IP spent its day and the relay cannot rotate it,
  so it now parks local until `retry-after` (read from that response, plus a 10s
  margin) instead of offering it first turn after turn. Local is
  deprioritised, never excluded — with WARP down the request still egresses
  local and gets its `429` rather than a `502`, and a rejected request costs no
  quota. `off` and `on` are unchanged, `/health` gains `localParkedForMs`, and
  the state is in-memory only.

- **`retry-after` forwarded on upstream errors**: a gate `429` carries the real
  seconds until the quota resets, and the relay used to drop it — only
  `content-type` was forwarded, so the client was left to guess midnight UTC
  (wrong for every other time zone). Status, `content-type` and `retry-after`
  now pass through; every other upstream header still stays upstream.

- **Resend once after a confirmed WARP exit rotation**: a response that would
  deliver a gate `429` now rotates the WARP exit and, only once that rotation is
  confirmed (`recycling` was observed during the poll, or `exits[]` changed
  against the pre-`POST` snapshot — `recycling: false` alone is not proof),
  resends the request exactly once through WARP. Only a non-error resend
  (`status < 400`) is delivered: any refused resend (`429`, `5xx`, other `4xx`
  such as `400`/`401`/`403`) logs its real status and delivers the original
  `429` byte-exact, as do an unconfirmed rotation and a timeout, and only ever
  before the first downstream byte. `off` is untouched (`sawWarp429`
  can never be true there), `/health` gains `warpResends` and
  `warpResendEnabled`, and `RELAY_WARP_RETRY_AFTER_RECYCLE=0` is the kill switch.
  The health path is warp-minimal's own, passed as `RELAY_WARP_HEALTH_PATH` from
  the shared config instead of being hardcoded.

- **`RELAY_WARP_RECYCLE_THRESHOLD` removed**: the recycle meter has exactly one
  correct value — rotate on the first warp-egress 429 — so the knob was dead
  configuration. The relay now rotates on the first observed warp 429; only
  `RELAY_WARP_RECYCLE_COOLDOWN_MS` remains as the burst-tolerance knob. The
  v0.2.0 note below claimed a default of 3; the shipped default was 1.
- **Gate quota model documented**: the free tier meters per egress IP and per
  UTC calendar day (`ipRateLimiter.ts` → `getRetryAfterDay`), returns
  `Retry-After` pointing at the next 00:00 UTC, has no idle decay, and gives a
  double daily allowance to IPs that are still "new"
  (`lifetimeCount < dailyLimit * 7`). Resting a burnt IP frees nothing; rotating
  it to a new one does.

## v0.3.0 — WARP network-error fallback (2026-11-01)

In warp mode "on", when the WARP fetch rejects with a network/socket error (not HTTP 429/403 quota error), fall back to the local egress before the first downstream byte so the client does not get a 502.

- Adds isNetworkError() helper
- Failover never happens after the first byte is delivered

Companion to warp-minimal v0.2.0 (MASQUE → WireGuard migration).

## v0.2.0 — Bun upgrades + WARP hot-reload + auto-recycle (2026-11-01)

### 🎯 Features
- **Hot-reload WARP mode**: `/free-bridge-warp off|auto|on` now applies on the next request **without restarting the relay** — relay pid survives the switch (verified via `/health`).
- **Auto-recycle exit on persistent 429s**: The opencode free gate counts quota per (session, egress IP). The relay counts consecutive warp-egress 429s (local 429s don't count; any success resets) and POSTs `/recycle` to the proxy at threshold (default 3, `RELAY_WARP_RECYCLE_THRESHOLD`) with a 5 min cooldown (`RELAY_WARP_RECYCLE_COOLDOWN_MS`). Degrades gracefully with one warning if `/recycle` not yet exposed by the proxy.
- **Supervisor auto-spawn**: `ensureWarp` falls back to the plugin-folder binary (`~/.pi/agent/pi-free-bridge/warp/warp-minimal.exe`) and passes `-config` automatically. Fixes "no proxy alive" 502 bursts when the proxy dies or Pi starts cold.
- **BOM tolerance**: Config files with UTF-8 BOM (Windows editors) now parse correctly in both relay and extension.
- **Stale-relay release**: Identity-guarded kill of old relays without pid (port-owner cmdline check), never blind.

### 🔧 WARP-minimal v7 alignment
- Multiplexed exits (shared pool, no cap of 2)
- Clean client-abort handling (no cooldown on local disconnect)
- Deadlock fixed (mutex in Acquire)
- Read deadline removed (no silent 30s stream kill)
- Persistent logging (`warp-minimal.log` next to binary) for 502 diagnosis
- `POST /recycle` endpoint for fresh exit IPs

### ✅ Verification
- **53 tests passing** (was 34), covering hot-reload helpers, key logic, auto-recycle streak, BOM tolerance
- E2E: 20/20 streaming SSE via warp, auto-recycle contract ready, supervisor spawns from plugin folder
- Hot-reload: pid stable across `/free-bridge-warp auto` ↔ `off`
- Supervisor: kill proxy → `ensureWarp` spawns from plugin folder → `warp=on`
- BOM config: real user file with BOM now reads correctly

### 📝 Notes
- WARP mode precedence unchanged: `PI_FREE_BRIDGE_WARP_MODE` env > config file > `off`
- 429 in `off` mode delivered byte-exact (no synthetic 502)
- `auto` mode sticky-elevation after warp-only success preserved
- Plugin folder for WARP binary: `~/.pi/agent/pi-free-bridge/warp/`

### 📦 Install
```bash
pi install git:github.com/Deury08/pi-free-bridge#master
```

## v0.1.1 (2026-10-31)

**Full Changelog**: https://github.com/Deury08/pi-free-bridge/compare/v0.1.0...v0.1.1

## v0.1.0 (2026-10-31)

## What's Changed
* feat: route the free tier through a Bun relay and harvest the session locally by @Deury08 in https://github.com/Deury08/pi-free-bridge/pull/1

## New Contributors
* @Deury08 made their first contribution in https://github.com/Deury08/pi-free-bridge/pull/1

**Full Changelog**: https://github.com/Deury08/pi-free-bridge/commits/v0.1.0
