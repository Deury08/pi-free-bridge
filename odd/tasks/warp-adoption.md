# warp-adoption — mejoras adoptadas de LarpCode (bridge side)

> Feature doc for the bridge-side improvements adopted from the LarpCode fork
> (Tazmyan/LarpCode, MIT, fork of OpenCode). Research and mapping came from the
> comparison run on 2026-12-31. Warp-exclusive items stay out of this repo, in
> `/home/polanco/Proyectos/warp-minimal/odd/tasks/larpcode-warp-adoption.md`.

## Specs

**S1** — original request, verbatim:

> ACABI DE SACAR UNA RELICE  ENTONCES AHORA VAMOS POR ESTO QUE INVESTIGAMOS , TENEMOS UN AGENTE DEL WARP PARA QUE TE COMUNIQUES CON EL Y APLIQUEMOS ESTAS MEJORAS

**S2** — approved bridge-side breakdown (from the prior reply, approved by S1):

1. **Guardia de ruta directa vs túnel** — trace `proxy:false` y comparar con la
   salida del túnel para detectar WARP/VPN del sistema anidado que quema cuota
   compartida aunque nuestro trace dé `warp=on`. Exclusivo del bridge;
   esfuerzo chico.
2. **Confirmación de exit fresco** en `rotateWarpExit`/`manualWarpRecycle`:
   rechazar IP saliente igual a la anterior o `/64` ya quemado. Esfuerzo medio.
3. **Historial persistido de rotaciones** (`ip_before/ip_after/status/error/retryAfterMs`)
   y uso por IP junto al ledger. Chico.
4. **Canonicalización de IP** (`::ffff:`, zone-id, brackets) en `quotaEgressKey`.
   Chico.
5. **PID record atómico + verificación de command-line del hijo** en
   `stopWarpProxy`. Chico.
6. **Runner cancelable** en vez de `execFileSync` bloqueante para
   install/update/stop. Chico.
7. **Smoke real gated + tests de rotación con binario falso.** Chico–medio.

**S3** — the warp split boundary, verbatim:

> si recuerda que tambien mi warp vive en otro repo si hay algo que es exclusivo del warp lo apuntamos para despues que en ese repo se trabaje eso

Los puntos exclusivos del proxy (rekey sin enrollment, rotación blue/green con
verificación previa, clasificación de fallas de registro, pool anycast) quedan
anotados en `warp-minimal/odd/tasks/larpcode-warp-adoption.md` (W1–W4) y no se
implementan aquí.

**S4** — attribution: any code adapted from LarpCode keeps the MIT notice, added to
the Third-party notices section of `LICENSE`: "Portions adapted from LarpCode
(MIT, Copyright (c) 2025 opencode)".

**S5** — boundary with the proxy, verbatim:

> OTRA COSA NO LIGUES COSAS DEL WARP EL WARP TINE SU ESCOPE Y SE FIJA DE LA SALUD DE LAS SALIDAS NO DE LA CUOTA ASI QUE DEJA BIEN ACOTADO Y AGNOSTICO EL TRABAJO QUE LE PONES PARA QUE NO SE LIGUEN LAS RESPONSABILIDADDES, YA QUE EL WARP PODIA ENLASARSE CON OTRO PYOYECTO Y DEBE FUNCIONAR AGNOSTICO , SI POR ALGUNA RASON TU NECESITAS QEU CAMBIEN UNA SALIDA O IP PERO ESTA SANA PAR EL WARP QUE SOLO SABE DE LA CONEXION EL NO DEBE ENTERARSE PORQUE TU LA CAMBIASTE

El proxy sólo sabe de conexión/salud de las salidas. La cuota, el ledger por IP y
el filtro de `/64`/IP quemada viven sólo en el bridge (`relay.mjs`): el bridge
nunca le pasa datos de cuota al proxy (nada de `avoid_prefixes` ni listas de IPs
quemadas), y cuando retira o reemplaza una salida sana para el proxy usa los
verbos existentes sin informarle el motivo.

## Tasks

Los slices se apilaron en una cadena revisada (cada commit ≤ ~170 líneas
cambiadas, review nativa aprobada y authority quemada). La cadena completa vive
en `feat/warp-adoption-relay` (y `feat/warp-adoption` apunta al mismo tip).

| ID | Spec | Route | Description | Commit | Review nativa |
|----|------|-------|-------------|--------|---------------|
| T1 | S2.1 | inline | Guardia de ruta directa vs túnel en `core/warp.mjs` (`parseTraceEgress`/`warpRouteMismatch`/`probeWarpRouteMismatch`, `warpTrafficReport` `routeMismatch`), diagnóstico | 8e31c24 | `review-521cf78fbfecaa9b` aprobada |
| T6a | S2.6 | inline | Runner básico `runWarpChildProcess` con `spawn` (`core/warp.mjs`) | 4828502 | `review-aef883910f854b4a` aprobada |
| T6b | S2.6 | inline | Timeout + `AbortSignal`, SIGTERM → SIGKILL acotado y wiring en `runWarpChild` (`core/warp.mjs`) | 33e5b53 | `review-a9344af7c9f8841e` aprobada |
| T5a | S2.5 | inline | `splitCommandLine`/`warpCommandLineMatches`/`warpCommandLineOf` + export de `warpConfigPath` (`core/warp.mjs`); corregido fail-closed (`seenConfig`) | 5c44429 | `review-37bff717f64e4b0f` aprobada tras corrección |
| T5b | S2.5 | inline | Gate de command-line en `stopWarpProxy`, enumeración async en `warpProcessesUnderInstall`, `stopWarpFromMenu` cableado (`core/warp.mjs`) | 9ad88e6 | `review-095d06e3ba6d9107` aprobada |
| T4 | S2.4 | inline | Canonicalización de IP (`::ffff:`, zone-id, brackets) en `quotaEgressKey` (`relay.mjs`) | 79f96b0 | `review-ba384089cd2d690a` aprobada |
| T2 | S2.2 | inline | Confirmación de exit fresco en `relay.mjs`: `freshExitRejection` + `judgeFreshEgress`/`finishRotation`; corregido: salida que salió del pool + match exacto de clave en ledger | f50eea3 | `review-d853a6166be679bf` aprobada tras corrección (3 CRITICAL) |
| T3a | S2.3 | inline | Historial persistido de rotaciones (`parseRotationHistory`/`appendRotationRecord`/`rotationIpUsage`/lectura-escritura atómica/aislamiento de tests) | d4f0626 | `review-99024830c25c1a95` aprobada |
| T3b | S2.3 | inline | Wiring de `recordWarpRotation` en `finishRotation` + tests de integración de rotación rechazada/confirmada | 0ef800b | `review-72b22704681a452c` aprobada |
| T7 | S2.7 | inline | `test/warp-rotation-smoke.test.mjs`: loopback con proxy falso + smoke real gated (`PI_FREE_BRIDGE_WARP_SMOKE=1`, `RELAY_WARP_PROXY`) | 3e59439 | `review-cf7259cdb5abf58b` aprobada |
| Docs | S4 | inline | `LICENSE` (atribución MIT de LarpCode), `docs/tecnico.md`, este feature doc | 43b6f4d y este commit | documentación pasiva, sin review debida |

## Log


**L1** — original request, verbatim:

> ACABI DE SACAR UNA RELICE  ENTONCES AHORA VAMOS POR ESTO QUE INVESTIGAMOS , TENEMOS UN AGENTE DEL WARP PARA QUE TE COMUNIQUES CON EL Y APLIQUEMOS ESTAS MEJORAS

**L2** — approved breakdown: the seven bridge-side candidates listed in S2,
from the research reply the owner answered with L1. Warp-exclusive items were
split to `warp-minimal/odd/tasks/larpcode-warp-adoption.md` under S3.

**L3** — coordination: the warp agent is a separate session; the peer catalog
listed seven unclassified sessions and `orchestrator_send_message` without a
recipient opened a picker the owner cancelled. The note in warp-minimal is the
durable handoff.

**L4** — boundary correction (S5): retirado `avoid_prefixes` del contrato del
proxy y `avoided_prefix` de los reasons; el rechazo de IP/`/64` quemada es
sólo del bridge.

**L5** — implementación y cierre: los dos workers `gentle-ai-worker` murieron
por cuota 429 (`FreeUsageLimitError`); `core/warp.mjs` dejó T5/T6 y los tests de
T1 en verde y T1 se completó inline; `relay.mjs` (T2/T3/T4) y T7 se hicieron
inline. Contrato final con el agente del warp: L6 + L9 (W3 `parse_1015` +
`retry_after_seconds`, sin `avoid_prefixes`). Slice boundary: 2 commits,
1157 líneas (b4ad404 core + e2d857b relay), más el commit de docs; el PR se
abre sobre `feat/warp-adoption`. Suite completa: 818 tests, 817 pass, 1
skipped (smoke real gated), 0 fail.

**L6** — split para review nativa y contrato final con el agente warp: la
review nativa del candidato completo (y de intentos de ~260-620 líneas) falló
por `reasoning-exhausted-output-budget` del modelo gratuito (`deepseek-v4.1-flash-free`,
32 000 tokens de salida); a indicación del dueño («DIVIDE MAS») el cambio se
re-cortó en slices chicos con 1-2 lenses cada uno hasta que cada uno cupo y fue
aprobado. El agente warp cerró el proxy en `41a8246` (PR #40 sobre la cadena
#31..#40): `error_class`+`retry_after_seconds` (solo con ventana numérica),
`last_rotation` con `ip_before`/`ip_after` null si no hay trace y `retry_after`
null sin rate limit, `capabilities.exits_history === true` top-level,
`swap_verified`/`last_rejected`/`enrolled_at`/`rekey` y `POST /rekey`; sin
`avoid_prefixes`/`avoided_prefix`. Slice boundary: 11 commits en
`feat/warp-adoption-relay` (~1202 líneas autoradas, lock files excluidos) sobre
`eb4b8af`; la cadena es el PR a abrir por el dueño (no pusheado ni mergeado).
Docker E2E (Pi + opencode + bridge + warp `41a8246`) queda pendiente de
coordinación, siempre con timeout.

**L7** — Docker E2E de flujo completo (sesión real) con warp `41a8246`:
contenedor `warp-e2e` con WARP real (2 exits sanos), bridge `70df6de` en
contenedor `pi-free-bridge-e2e`, config compartida `listen` apuntando al warp
remoto (`pfb-warp-e2e:8789`). Pi `-p "Responde unicamente con la palabra: hola"`
con `crux-alpha-free` respondió `hola` a través de relay → warp → WARP → modelo;
`/health` del relay mostró `warpMode:on`, `warpProxy` remoto, `warpExits:structured`
y `warpExitsDetail.usable:2`; `/exits` del warp expuso `enrolled_at`,
`error_class:""` y `retry_after_seconds` omitido; `capabilities.exits_history:true`
top-level, `swap_verified:true` y `rekey:true`. `POST /warp/recycle` hizo un swap
aceptado y el warp actualizó `last_rotation` (`2a09:bac5:3052:323c::501:16` →
`2a09:bac5:3057:323c::501:59`); el segundo prompt post-rotación volvió a responder
`hola`. Hallazgos externos del entorno: los exits WARP comparten cuota gratis de
opencode.ai (429 → park/recycle del relay; registro WARP devuelve 429/1015 con
`retry_after_seconds`), y el barrido manual con pool sano usa `swap`
(`rotated:false` en el relay), que actualiza `last_rotation` del warp pero no
escribe `pi-free-bridge-warp-rotations.json` (el historial del bridge sólo se
registra en el camino `runWarpRotation`). En Docker también quedaron verdes:
`go vet ./...`, `go test -count=1 ./...` y build de warp `41a8246`
(`GOFLAGS=-buildvcs=false` por montaje read-only), container E2E de Pi y de
opencode (`opencode models` listó 10 modelos y el prompt devolvió `hola`; el
primer intento de `opencode models` fue intermitente y el reintento pasó).

**L8** — entrega en PRs encadenados y release 0.9.2: el dueño pidió «ENTREGA pr encadenados, dividido que entren en la revision del deezep» y luego «cuando entregues saca relice 0.9.2 y tambien dice al warp para que saque la relice tambien». Se creó la cadena de 13 PRs sobre `master` (cada rama apilada sobre la anterior): #149 `01-route-guard` → #150 `02-child-runner` → #151 `03-pid-identity` → #152 `04-egress-identity` → #153 `05-rotation-history` → #154 `06-tests-docs` → #155 `07-hot-pool-resize` → #156 `08-panel-a11y` → #157 `09-panel-live-state` → #158 `10-panel-docs` → #159 `11-warp-wait-deadline` → #160 `12-watchdog-config` → #161 `release/0.9.2`. Slice boundary final: 20 commits de features (3673 líneas autoradas, lock files excluidos) + commit de release `a3a5dc2` sobre `release/0.9.2`; cada PR mantiene tests/docs con la unidad que verifican y queda por debajo del presupuesto del revisor. Suite completa en `release/0.9.2`: 840 tests, 839 pass, 1 skipped, 0 fail. Se avisó al agente warp (`01a2cec0…`) para que saque la release de `warp-minimal` (mensaje aceptado, respuesta pendiente). Publicación npm y merge de la cadena quedan para el cierre del dueño.
