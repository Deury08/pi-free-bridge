# Menu WARP tuning + link al panel web

## Specs

- S1: «en el menu, seccion WARP, configurar las salidas (lo mismo que el panel: tope de salidas warpMaxExits y tamano del pool del proxy WARP)»
- S2: «que debajo del menu aparezca el link para abrir el panel en el navegador»
- S3: «El link debe verse aunque el relay no corra.»

## Tasks

- T1 | S1-S3 | inline/delegado | pendiente

## Log

- L1: Pedido del dueño (vía peer `01a24ee5`, correlación `d54062bc1463ba2116c49eada6ac9d7b`): «en el menu, seccion WARP, configurar las salidas (lo mismo que el panel: tope de salidas warpMaxExits y tamano del pool del proxy WARP)» y «que debajo del menu aparezca el link para abrir el panel en el navegador». «El link debe verse aunque el relay no corra.»
- L2: Contrato del peer (cambios suyos sin commitear en `core/menu.mjs`, `core/relay.mjs`, `core/panel.mjs`, `packages/opencode/src/tui.js`):
  - `core/relay.mjs` exporta `MAX_WARP_TUNING_VALUE`, `normalizeWarpMaxExits`, `readWarpPoolSize`, `writeWarpPoolSize`, `PANEL_PATH` (vía `core/menu.mjs`).
  - `core/menu.mjs` exporta `PANEL_PATH`, `panelUrl(port)`, `panelOpener(url, platform)`, `openPanel(url, options)`, acciones nuevas `set-warp-max-exits` y `set-warp-pool-size` (`kind: input`, `min: 1`, `max: 64`, campos `warpMaxExits` / `warpPoolSize`) en la sección WARP; `menuInput(id, { deps })`; `runMenuAction` con collaborator `warpConfig` (`{ read, write(size) }`); max exits escribe con `writeBridgeConfig({ warpMaxExits })`, pool con `writeWarpPoolSize`.
  - `core/panel.mjs` re-exporta `PANEL_PATH` desde `menu.mjs`.
  - Peer ya renderiza el prompt en `packages/opencode/src/tui.js`.
- L3: Reparto de archivos: peer = `core/**`, `packages/**`; mío = `relay.mjs`, `index.ts`, `test/**`.
- L4: Mientras el commit del peer no esté, `core/relay.mjs` y `core/menu.mjs` de este worktree NO exportan ese contrato: `node --test` sobre `relay.mjs`/`index.ts` falla al importar. La verificación real corre en la rama del PR combinada.
