# Panel config y watchdog por defecto

## Specs

**S1** — watchdog encendido por defecto (pedido textual del dueño):

> EL WHASDOG VIENE POR DEFECTO ENCENDIDO , ADEMAS EN EL PANEL DEBEN ESTAR TODAS LAS CONFIG PARA CAMBIAR TAMBIEN EL TIEMPO DEL WAHSDOG ETC

**S2** — el panel expone todas las configuraciones editables del relay, incluido el tiempo
(intervalo) y el modelo del watchdog, y el modo de hilo (`wireMode`):

> EL WHASDOG VIENE POR DEFECTO ENCENDIDO , ADEMAS EN EL PANEL DEBEN ESTAR TODAS LAS CONFIG PARA CAMBIAR TAMBIEN EL TIEMPO DEL WAHSDOG ETC

**S3** — distribución del panel intuitiva, comprensible y fácil de manejar:

> TAMBIEN EL PANEL DEBE ARREGLARSE LA DISTRIBICION PARA QUIE SEA INTUITIVA Y SE PUEDA ENTENDER Y MANEOBRAR FACIL

## Tasks

- T1 S1 — `normalizeWatchdog` default encendido (config ausente/true/objeto sin `enabled:false`); `false` explícito lo apaga; docs y tests.
- T2 S2 — controles del panel para intervalo y modelo del watchdog, `wireMode` (`v1`/`v2`), toggle y guardado; ruta `POST /panel/wire-mode` + `panelDeps.setWireMode`; validación de intervalo 1..86400.
- T3 S3 — reagrupar el panel en Estado/Egress, Configuración por tarjetas (WARP, Watchdog, Reemplazo, Avanzado), Actividad y Modelos; responsive y accesible con los mismos IDs/contratos.
- T4 — tests, docs y suite completa.

## Log

- L1: "EL WHASDOG VIENE POR DEFECTO ENCENDIDO , ADEMAS EN EL PANEL DEBEN ESTAR TODAS LAS CONFIG PARA CAMBIAR TAMBIEN EL TIEMPO DEL WAHSDOG ETC"
- L2: "TAMBIEN EL PANEL DEBE ARREGLARSE LA DISTRIBICION PARA QUIE SEA INTUITIVA Y SE PUEDA ENTENDER Y MANEOBRAR FACIL"
- L3: Implementado en `core/panel.mjs`, `relay.mjs`, `test/watchdog.test.mjs`, `test/core-panel.test.mjs`, `test/core-panel-runtime.test.mjs`, `test/panel-state.test.mjs` y `docs/tecnico.md`. `normalizeWatchdog` queda encendido por defecto (solo `false`/`enabled:false` lo apaga). El panel suma `watchdog-interval` (1..86400), `watchdog-model` (con datalist del catálogo), `apply-watchdog`, `select#wire-mode` + `apply-wire-mode`, `POST /panel/wire-mode` y `panelDeps.setWireMode` (rechaza `v3`, respeta `RELAY_WIRE_MODE` por entorno y preserva el resto del JSON). Reorganización: Estado y egress (span 7), Configuración por tarjetas (span 5), Actividad (span 4) y Modelos (span 8), con breakpoints 1100/900/700/380 y los mismos contratos accesibles. `node --test test/*.test.mjs`: 840 tests, 839 pass, 1 skipped, 0 fail.
