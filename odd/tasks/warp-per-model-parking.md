# Parqueo de salida por (dirección, modelo)

Medido en vivo el 2026-12-14: sobre **una sola salida** (`warp-18f12bf367481204`,
IP `2a09:bac5:3054:323c::501:38`), `deepseek-v4.1-flash-free` dio 429 mientras
`flint-v1.1-free`, `iceman-free`, `nemotron-3.5-lightning-free` y `subq-savant-1.4-free`
dieron **200**, en la misma corrida.

Hoy `parkQuotaEgress` (`relay.mjs:2276`) parquea por IP: ese 429 habría sacado la
salida de circulación ~67 minutos **para todos los modelos**.

## Specs

- **S1** — Un 429 de un modelo en una dirección parquea **(dirección, modelo)**, no la
  dirección entera. Cita del dueño: *"aun no me convence, quiero estar seguro y qu eno
  sea que queme todas essa salidas, si puedes apuntar la ip[ tambien seria bueno"*.
- **S2** — El ledger existente se sigue leyendo: un archivo sin `parked_by_model` se
  comporta como hoy. No se migra ni se reescribe el archivo.
- **S3** — Reciclar (rotar salida) sólo cuando **no queda ninguna salida limpia**.
  S9 del propio relay: *"while a clean exit exists, rotating burns an enrollment for
  nothing"*. Un 429 de modelo no debe gastar un registro de Cloudflare (`1015`).
- **S4** — El parqueo sin modelo (egreso local, fallos no atribuibles a un modelo)
  sigue siendo global, igual que hoy.

## Tasks

- T1 (S1, S2, S4) — `parkQuotaEgress`/`isEgressParked`/`cleanWarpExits`/`chooseWarpExit`
  aceptan `model` opcional; `parked_by_model` en el ledger; llamadores del camino de
  egreso pasan el modelo del request. Commit: fdc4854 (rebase sobre `b4a9d1e`).
- T2 (S3) — La rotación se decide por "no queda salida limpia", no por el streak de 429.
  Commit: fdc4854, corregido en 75f144d (ver L6).
- T3 (S1, S3) — Tests que discriminan: dos modelos en la misma dirección; y rotación
  pedida sólo cuando todas están parqueadas. 7 tests nuevos en `test/relay.test.mjs`.

## Log

- L1 (dueño): *"con esto que mejora podemos hacer?"*
- L2 (dueño, al elegir opción): M4 primero: node vs bun.
- L3 (dueño): *"en bun es que funciona el relay"* / *"opencode usa bun y eso es una firma
  para detectar que la peticion se envia desde opencode"*.
- Evidencia M4: `GATE-DIAGNOSIS.md:47-56` y `relay.mjs:1-10` — el gate rechaza ClientHello
  que no sea de Bun. Cerrado como diseño, no como defecto.
- Evidencia M1: corrida de 10 modelos sobre una salida; 4 dieron 200, 3 dieron 429.

- L4 (fdc4854, verificación): `node --check relay.mjs` y `node --check core/relay.mjs` OK.
  Suite completa `node --test`: 731 pass, 0 fail. Diferencial inline: ledger legacy
  sigue parqueando global; parqueo por modelo bloquea sólo ese modelo y deja limpias
  las otras salidas para modelos distintos; parqueo global sigue bloqueando a todos.

- L5 (review nativo `review-56afb663322b5e63`, aprobado y burnéado): R3-001 CRITICAL —
  mi cambio reescribía la línea de stderr del parqueo (`parked for <modelo> for <N>s`,
  con el `for` duplicado) para el camino común. Corregido: la línea vuelve a ser
  byte-idéntica y el modelo ya viaja en el evento estructurado `warp_parked`.
- L6 (R4-001 del mismo review, follow-up que resultó ser una regresión propia): la guarda
  de reciclado equiparaba "todas limpias" con "hay salida limpia", pero el ledger NO
  registra nada para un 429 sin `retry-after` parseable ni para `session_suspect`. Ese
  caso perdía la única recuperación que tenía (la rotación). Ahora `shouldSkipWarpRecycle`
  exige una salida parqueada **y** una limpia; todo-limpio y todo-parqueado vuelven a la
  rotación de baseline. Commit: 75f144d.
- L7 (verificación final): `node --check` en `relay.mjs` y `core/relay.mjs` exit 0; suite
  completa `node --test` **744/744 exit 0**. Nada pusheado.
