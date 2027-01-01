# Panel: live WARP pool resize, full function and accessibility review

## Specs

- **S1** — "NO SE PUEDE CAMBIAR LA CANTIDAD DE SALIDAS EN CALIENTE ESTO DEBERIA PODER HACERSE": changing the proxy WARP pool size from the panel apply to the running proxy without a restart, while persisting the config for the next start and reporting the real outcome.
- **S2** — "QUIERO QUE REVISES EL PANEL POR COMPLETO TANTO LA FUNCIONES COMO CON LOS TAMANOS DE PANTALLA QUE SEA ACCESIVLE PARA EL USUARIO , LO CORRIGES": review every panel function and screen size, fix real functional/UX/accessibility defects, and keep every existing behavior covered.
- **S3** — "EN ENGRAM EME GUARDA LAS VERSIONES QUE AHORA ESTAN FUNCIONANDO ASI LO TENEMOS ESCRITO PARA VOLVER A ESTAS VERSIONES": store the running versions in Engram as a rollback reference.

## Tasks

- T1 | S1 | route: parent inline | commit: `c95484a` — live pool resize in `relay.mjs` (`resizeWarpPool`, panel `setPoolSize`), live proxy pool shown over stale config, tests in `test/core-panel-hot-pool.test.mjs`.
- T2 | S2 | route: parent inline | commit: `d9760d2` — responsive CSS and accessible markup in `core/panel.mjs` and `test/core-panel.test.mjs`.
- T3 | S2 | route: parent inline | commit: `286f9d4` — truthful live JS/action feedback and keyboard/assistive behavior in `core/panel.mjs`, runtime coverage in `test/core-panel-runtime.test.mjs`.
- T4 | S2-S3 | route: parent inline | commit: `aecbf59` — docs/tecnico.md, feature evidence, final full-suite record.

## Log

- **L1** — "BUENO ENTONCES QUIERO QUE ARREGLES EN EL PANEL NO SE PUEDE CAMBIAR LA CANTIDAD DE SALIDAS EN CALIENTE ESTO DEBERIA PODER HACERSE Y QUIERO QUE REVISES EL PANEL POR COMPLETO TANTO LA FUNCIONES COMO CON LOS TAMANOS DE PANTALLA QUE SEA ACCESIVLE PARA EL USUARIO , LO CORRIGES Y EN ENGRAM EME GUARDA LAS VERSIONES QUE AHORA ESTAN FUNCIONANDO ASI LO TENEMOS ESCRITO PARA VOLVER A ESTAS VERSIONES"
- **L2** — S3 done before any source edit: Engram obs 208 (`ops/running-versions`) stores relay 0.9.1 (`~/.free-bridge/relays/relay-0.9.1/relay.mjs`, release `eb4b8af`, sha256 `e70d44…`) and warp build `f5f4693` (`~/.free-bridge/warp/warp-minimal`, sha256 `ec23fc…`), pointer/config paths and hashes; `membership.json` was not read or copied.
- **L3** — Panel map: `setPoolSize` only called `writeWarpPoolSize` and never called the proxy; `loadState` preferred the file value over the proxy's; `warpPoolConfigPath` is an optional override (undefined in production falls back to `warpConfigPath()` = `~/.free-bridge/warp/config.json`, never the bridge config file). The running legacy warp already declares `capabilities.exit_control.add/remove` and serves `POST /exits {"count":N}` and `DELETE /exit/<id>?drain=true`, so live resize can work on the current install.
- **L4** — T1–T3 verified: focused panel suites (65 tests) pass, full suite `832 tests · 831 pass · 1 skipped · 0 fail` (26.3 s), T2 tree re-run in an isolated archive (52 tests pass), and a local mock-backed browser check showed no horizontal page overflow at 320/390/768/1280 px, 44 px touch targets at 390 px, 3-column grid at 1280 px, and the accessible tree exposes skip link, main landmark, regions and captioned tables. Slice boundary: branch `feat/warp-adoption-relay` now holds the earlier warp-adoption slices plus these three reviewable commits; publish as separate PR slices against the owner's decision (no push, no PR, no tag done).
- **L5** — T4 docs/feature slice at `aecbf59`; verification evidence remains the full suite run above.
