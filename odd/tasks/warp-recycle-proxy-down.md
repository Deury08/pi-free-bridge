# Recycle con el proxy WARP caído: decir la verdad y no pegarle al relay

## Specs

- S1: «`pi-free-bridge warp recycle`: WARP estaba caído (proxy 127.0.0.1:8789 sin proceso) y el comando imprimió `1. recycle — refused, usable count unknown` / `result: stopped (not_confirmed)`; causa: `refusalReason` devuelve `not_confirmed` para cualquier fallo que no sea `in_flight`/`no_proxy`, aunque el proxy ni conteste `/health`»
- S2: «index.ts no intenta levantar WARP antes de pedir el recycle» → antes de `requestWarpRecycle`, si hay binario (`warpReady()`) llamar `await ensureWarp()`; si no hay binario o `ensureWarp()` fue false, avisar claro y **no postear** el recycle con: «el proxy WARP no responde y no se pudo arrancar / no hay binario: Anda a WARP -> Instalar / actualizar WARP (o WARP: on / off) y volve a intentar; nada se rotó.»
- S3: si el relay igual contesta `reason: "proxy_down"`, agregar al pie la línea: `proxy_down    el proxy WARP no contesta — arrancalo o reinstalalo con WARP -> Instalar / actualizar WARP.`

## Tasks

- T1 | S1 | `relay.mjs` + `test/relay.test.mjs` | pendiente
- T2 | S2-S3 | `index.ts` + tests `test/**` | pendiente

## Log

- L1: Incidente real del dueño (vía peer `01a24ee5`, correlación `aac171dfbca49a34542e0300e31aec99`): WARP caído (proxy 8789 sin proceso; relay 0.8.6 vivo), `warp recycle` respondió `refused, usable count unknown` / `not_confirmed`. Tuvo que reinstalar warp-minimal.
- L2: Contrato del peer (en su working tree, `core/menu.mjs`): antes de `recycle-warp` llama `ensureWarp()` si no hay deps inyectadas (o si el host inyecta `ensureWarp`), y si no levanta devuelve «El proxy WARP no responde ... Instala o actualiza WARP» sin pegarle al relay; `describeRecycle` acepta `result.status` además de `result.state`.
- L3: Reparto: peer = `core/**` y tests `core-menu`/`opencode-tui`; mío = `relay.mjs`, `index.ts`, tests míos (`test/relay.test.mjs`, nuevos).
