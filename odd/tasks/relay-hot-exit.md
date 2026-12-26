# Unidad: el relay repara una salida parkeada en caliente

L1 (pedido del dueño, verbatim): «hola te[ngo una idea que es poder cambiar de salida del warp osea si una salida tiene la ip parqueada teminar la conexion en el warp y seguir usando las que quedan  y mientras ir levantando otra sin hacer recicle par aesto tengo al agente del warp ID: 01a2ae3e-b97e-75b1-a10e-01910e18664f trabajando en investigar y permitir levantar las salidas en caliente, puedes comunicarte con el agente pero no le digas nada de parqeuos etc ya que el warp debe ser agnostico, y el relay es que debe saber que se hace y por que»

## Specs

**S1.** Cuando una salida de warp tiene la IP parqueada (estado `cooldown`) y el proxy declara los verbos de control de salidas, el relay la da de baja nombrándola (`DELETE /exit/<id>?drain=true`) en vez de reciclar el pool entero; las demás salidas siguen sirviendo sin interrupción y sin `POST /recycle`.

**S2.** Por cada salida dada de baja, el relay pide una salida nueva en caliente (`POST /exits {"count": 1}`) y espera a que aparezca una salida nueva usable antes de reenviar; no usa el resultado por request, observa el pool.

**S3.** Warp sigue agnóstico: el relay sólo llama a los verbos nuevos si `/health` declara `capabilities.exit_control.add === true` y `capabilities.exit_control.remove === true`. Ausente o sin esas claves = build legacy: no se sondean endpoints nuevos y el camino de recycle de siempre queda intacto.

**S4.** Sólo son candidatas a baja las salidas en `cooldown` del snapshot de `/health`; nunca las sanas, `in_use`, `draining`, `removing` ni `starting`. Si el proxy rechaza la baja (`409 no_standby`, `404 unknown_exit`, `409 op_in_progress`, `500 state_write_failed`), el relay no insiste y, si no dio de baja ninguna, cae al recycle de siempre.

**S5.** El resultado se registra en el event log (`exit_remove_ok`/`exit_remove_refused`/`exit_remove_failed`, `exit_add_ok`/`exit_add_refused`/`exit_add_failed`, `hot_exit_ok`/`hot_exit_failed`) y en stderr una línea breve; `/health` y las respuestas existentes conservan sus claves.

**S6.** El swap por 429 sigue igual cuando no hay salidas parkeadas, y las pruebas cubren: parseo de la capacidad, baja+alta en caliente sin recycle, gating legacy sin llamadas nuevas, y caída al recycle si la baja se rechaza.

## Tasks

- T1 — leerr `capabilities.exit_control` en `/health` y snapshot (S3).
- T2 — verbos `retireWarpExit` y `addWarpExits` gateados + política de salidas en `cooldown` (S1, S2, S4, S5).
- T3 — integrar en `runWarpRotation`/`maybeRecycleWarp`/barrido manual con fallback (S1, S2, S4).
- T4 — tests y docs (S5, S6).

## Log

- L1: pedido original del dueño en esta sesión.
- Contrato congelado del lado warp: `warp-minimal/odd/tasks/warp-hot-exit-lifecycle.md` S1-S14 (`DELETE /exit/<id>` default drain=true → 202 `{removed,desired}` o 404/409/500; `POST /exits` → 202 `{requested,desired}`; `capabilities.exit_control` con `add/remove/swap_modes/standby`).
- Estado warp: T1/T2 en `feat/hot-exit-lifecycle`; T3 (add/remove + `exit_control.add/remove`) en curso, aviso del agente de warp cuando aterrice. El relay implementa contra el contrato congelado y queda inerte contra builds actuales.
- Relay implementado: `warpExitControl`/`cachedExitControl`, `retireWarpExit`, `addWarpExits`, `hotRetireParkedExits`, integración en `runWarpRotation`/`manualWarpRecycle`/`maybeRecycleWarp`; 4 tests nuevos en `test/relay.test.mjs` (rojo contra la base, verde después); sección en `docs/tecnico.md`.
- Suite completa: 769/770 en dos corridas; el fallo es el flake preexistente de `test/relay-panel-door.test.mjs` (`/panel` tarda ~3 s en un relay fresco y el test aborta a los 5 s bajo carga).
- Revisión RDD `review-cad9c2c3cb70b082` (medium, 4 lentes): `review-risk` capturado; `review-resilience` timeout de stream sin resultado; `review-readability` y `review-reliability` fallaron con `reviewer-empty-output` (el modelo revisor `oc-sdk-zen/deepseek-v4.1-flash-free` agotó 32k tokens de salida razonando). Revisión bloqueada por el proveedor; autoridad sin cerrar, sin commits.
- Warp T3 aterrizó en `feat/hot-exit-lifecycle` commit `91650b0`: `POST /exits` (202 `{ok,requested,desired}`, 400 `invalid_count`), `DELETE /exit/<id>` (`drain=true` default, 202 `{ok,removed,desired}`, 404 `unknown_exit`, 409 `no_standby`/`op_in_progress`, 500 `state_write_failed`, 501), `/health` aditivo `desired`/`starting`, estados con precedencia `removing > draining > cooldown > starting > in_use > healthy`, `capabilities.exit_control = {add:true, remove:true, swap_modes:[...]}` y `capabilities.exits === true`. Contrato coincide con lo implementado en el relay; confirmado al agente de warp. El warp vivo en `:8789` sigue en build `85cca89` (sólo `capabilities.exits`), así que el camino caliente queda inerte hasta reiniciar/actualizar warp.
- Warp T4 aterrizó en `c323bbe`: reservas hot standby opt-in (`standby` en config, default 0), `capabilities.exit_control.standby: true`, `standby[]` aditivo en `/health`; un swap make-before-break o `POST /exits` promueve una reserva sin enrollment en el camino crítico y `exits` sigue booleano exacto `true`. Sin acción del lado relay: teclas aditivas toleradas y el relay sigue gateando sólo por `add`/`remove`.
- Warp T5 y release v0.5.1: WireGuard con el mismo contrato de verbos y `membership.json` stack-scoped; relay compatible sin cambios.
- División en slices sobre `feat/relay-hot-exit-slices`: `7c3b13f` (adopción de relay sano, revisada y aprobada `review-72791e3ee4fea9d2`), `9ff9b6f` (exclusiones de sweep/recycle, revisada y aprobada `review-fbd66327e720dfd6`), `19bf1f5` (parseo de `exit_control`, revisada y aprobada `review-3207f23b5437e208`), `4eae4ba` (clientes de verbos, revisada y aprobada `review-a7ac223217473968`), `9e70933` (política de parkeados), `fe125c2` (integración en sweep/rotación/auto), commit final de tests legacy/rechazo y docs.
- Revisión RDD de `fe125c2` (antes `14048aa`, `review-1fd0670ecdccb137`, high por escalación item 3): hallazgo crítico `R4-1` corregido (el camino caliente pasaba `hot.retired` como drenados a `waitForPoolReplacement` y esperaba la desaparición de un id que queda `draining`; ahora confirma el nuevo id usable con `[]` y el test cubre el estado `draining`), validado y aprobado.
- Revisión RDD de `9e70933` (`review-53f26dd6b90fa332`): el refuter encontró el crítico `R4-partial-retire-no-fixforward` (si la baja se aceptaba y el alta fallaba, `fallback` quedaba en `false` y no se pedía reparación); corregido a `fallback: !ok` con prueba del caso parcial, validado y aprobado. Suite completa: 773/773.
