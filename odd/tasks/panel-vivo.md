# Panel vivo y configurable

## Specs

S1. "quiero que se vea mas vivo" — la consola de `/panel` se actualiza sola sin recargar la página (poll de `/panel/state` cada 2 s), refresca los números y estados del DOM en el lugar, y marca actividad/tiempo de actualización visiblemente (sin `<meta refresh>`, sin `location.reload()` para el refresco normal).

S2. "que se configure todo hasta cuantas salidas debe tener el relay" — el panel permite ver y cambiar todas las claves configurables del relay en caliente:
- modo WARP (`warpEnabled`: off/auto/on) — ya existe
- reparto de salidas (`warpExitMode`: default/fifo/parallel) — ya existe
- modo de hilo (`wireMode`) — nuevo en el panel
- **límite de salidas WARP que usa el relay** (`warpMaxExits`, nuevo): entero ≥1; el relay sólo elige entre las primeras N salidas usables del pool. Al cambiarlo se aplica en caliente (misma disciplina que `warpExitMode`: leer en cada request).
- **tamaño del pool del proxy WARP** (`pool_size` en `~/.pi/agent/pi-free-bridge/warp/config.json`): el panel lo muestra y lo puede escribir; se aplica cuando el proxy WARP arranque/reinicie (el panel lo dice explícitamente). Toda escritura conserva las otras claves del archivo.

S3. "ver las parqueadas" — el panel lista las entradas parqueadas del ledger de cuota (`quota-ledger.json`): IP/egress, hasta cuándo (ventana restante), modelos parqueados por modelo (`parked_by_model`), motivo y hits. Sin entradas → "nada parqueado".

S4. "ver si ahotra estoy en una ip paraqueada" — el panel muestra el egress actual: `local` (IP de la máquina) y la salida WARP activa (la que elegiría el próximo intento); y si esa IP está parqueada, con la ventana restante. También la lista por salida: id, estado, ip, parqueada sí/no, hasta cuándo.

## Tasks

- T1 S3-S4 route: `loadState` en `relay.mjs` publica `exits[]` (id, state, ip, usable, parkedForMs, parkedByModel), `parked[]` del ledger y `egress.now` (local + salida WARP elegida) con su estado de parqueo; corrige `exitsUsable` usando las salidas usables de verdad. Tests en `test/core-panel.test.mjs` (o nuevo `test/panel-state.test.mjs`).
- T2 S1-S2-S3-S4 route: `core/panel.mjs` — refresco vivo del DOM (sin reload), secciones "Salidas", "Parqueadas", "Egress actual", y controles de configuración (wire mode, límite de salidas, pool del proxy) con Aplicar + confirmación y textos del relay.
- T3 S2 route: `warpMaxExits` en config del relay (lectura en caliente en la selección de salida `preferredExitForAttempt`/`chooseWarpExit`/`cleanWarpExits`), ruta `POST /panel/settings` (o rutas por clave) y tests.
- T4 S2 route: `pool_size` del proxy WARP: lectura desde `warpConfigPath()`, escritura en `warpConfigPath()` conservando claves, ruta del panel y tests.

## Log

L1. "genial, ahora el panel, quiero que se vea mas vivo que que se configure todo hasta cuantas salidas debe tener el relay etc , tambien ver las parqueadas y ver si ahotra estoy en una ip paraqueada etc"
L2. "Las dos cosas" (límite de salidas que usa el relay + tamaño del pool del proxy WARP).
L3. Peer confirmó que el panel queda a mi cargo ("Nada mio en core/panel.mjs, core/warp.mjs ni panelDeps/loadState… tomalo vos").
L4. T1+T2 entregados en PR #99 (`feat/panel-vivo`): `96ee9a6` (estado) y `0e042b4` (consola viva). Slice de 747 líneas en dos commits; la consola se mantiene en el mismo PR.
L5. T3 y T4 van en rama apilada `feat/panel-settings` sobre `feat/panel-vivo`.

## Log (cont.)
- L6: El dueño decidió que `cpamc-free-bridge` **no se publica** (queda en el árbol, sin publicar en npm).
- L7: origin/master quedó adelante de lo local: PR #109 `681aab0` (adapters 0.8.6) y, en camino del peer, el e2e de opencode (segundo step dentro del job `container-e2e`, archivos `Dockerfile.opencode`, `opencode-e2e.sh`, `opencode-e2e-run.sh`); required checks sin cambios: `[unit, container-e2e]`.
- L8: extensión instalada en la máquina actualizada con `pi update npm:pi-free-bridge` → 0.8.2 a 0.8.6; el relay vivo (pid 174493) corre 0.8.6 desde `relays/relay-0.8.6/relay.mjs`.


L9: T2 se completó con el rediseño pedido en `odd/tasks/panel-watchdog-config.md`: la consola queda en cuatro paneles (Estado y egress, Configuración por tarjetas con WARP, cantidad de salidas, watchdog con intervalo/modelo, reemplazo y modo de hilo, Actividad y Modelos), conserva accesibilidad y breakpoints 1100/900/700/380, y agrega la ruta `POST /panel/wire-mode` más los controles de watchdog que faltaban.
